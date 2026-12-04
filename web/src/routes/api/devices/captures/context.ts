import { createFileRoute } from '@tanstack/react-router';
import type { VectorizeIndex } from '@cloudflare/workers-types';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { pid } from '@/db/ids';
import * as capturesRepo from '@/db/repo/captures';
import { embeddings } from '@/db/schema';
import { createAiRunner, type CreditEnv } from '@/lib/ai/credit-runner';
import { embedTexts } from '@/lib/ai/embed';
import { buildCaptureContextMd, buildCaptureEmbeddingText } from '@/lib/captures/context-md';
import { isSupportedImageType, extractVisualText } from '@/lib/vision';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { resolveIngestActor } from '@/server/device-auth';
import { publishSync } from '@/server/drops-hub';
import { chunkText, runBatched } from '@/server/processing/shared';
import { captureKey, deleteObject, putObject } from '@/server/r2';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';
import { emitWebhookEvent, webhookEnv, webhookItem } from '@/server/webhooks';

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const clientIdSchema = z.string().uuid();

const IMAGE_EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const MAX_TEXT_FIELD_BYTES = 262_144;

const contextPayloadSchema = z.object({
  appName: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  bundleId: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  windowTitle: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  pageUrl: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  userNote: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  selectedText: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  axText: z.string().max(MAX_TEXT_FIELD_BYTES).nullable().optional(),
  width: z.number().int().positive().max(16_384).nullable().optional(),
  height: z.number().int().positive().max(16_384).nullable().optional(),
});

function trimOrNull(value: string | null | undefined, maxLen: number): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Ingest a Screen Awareness snapshot from the Mac app (`multipart/form-data`).
 * Stores optional JPEG + rich app/browser/Accessibility context + markdown + Vectorize chunks.
 */
export const Route = createFileRoute('/api/devices/captures/context')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }

        let form: FormData;
        try {
          form = await request.formData();
        } catch {
          return Response.json({ error: 'invalid multipart payload' }, { status: 400 });
        }

        const clientId = clientIdSchema.safeParse(form.get('clientCaptureId'));
        if (!clientId.success) {
          return Response.json({ error: 'invalid clientCaptureId' }, { status: 400 });
        }

        const rawContext = form.get('contextJson');
        let parsedContext: z.infer<typeof contextPayloadSchema> = {};
        if (typeof rawContext === 'string' && rawContext.trim()) {
          let decoded: unknown;
          try {
            decoded = JSON.parse(rawContext);
          } catch {
            return Response.json({ error: 'invalid contextJson' }, { status: 400 });
          }
          const validated = contextPayloadSchema.safeParse(decoded);
          if (!validated.success) {
            return Response.json({ error: 'invalid contextJson fields' }, { status: 400 });
          }
          parsedContext = validated.data;
        }

        const rawFile = form.get('file');
        const imageFile = rawFile instanceof File && rawFile.size > 0 ? rawFile : null;
        let imageType = '';
        let imageExt = '';
        if (imageFile) {
          if (imageFile.size > MAX_IMAGE_BYTES) {
            return Response.json({ error: 'screenshot too large (25 MB max)' }, { status: 413 });
          }
          const normalized = (imageFile.type || 'image/jpeg').split(';')[0].trim().toLowerCase();
          if (!Object.hasOwn(IMAGE_EXT_BY_TYPE, normalized)) {
            return Response.json({ error: `unsupported image type: ${normalized}` }, { status: 415 });
          }
          imageType = normalized;
          imageExt = IMAGE_EXT_BY_TYPE[normalized];
        }

        const db = getDb();
        const existing = await capturesRepo.getByClientId(db, {
          userId: actor.userId,
          clientCaptureId: clientId.data,
        });
        if (existing) {
          return Response.json({ id: existing.id, idempotent: true });
        }

        const chargedAt = Date.now();
        const overQuota = await guardUserQuota(actor.userId, 'capture-sync', chargedAt);
        if (overQuota) return overQuota;

        const rawCapturedAt = Number(form.get('capturedAt'));
        const createdAt =
          Number.isFinite(rawCapturedAt) && rawCapturedAt > 0 && rawCapturedAt <= Date.now() + 60_000
            ? Math.floor(rawCapturedAt)
            : Date.now();

        const appName = trimOrNull(parsedContext.appName, 256);
        const bundleId = trimOrNull(parsedContext.bundleId, 256);
        const windowTitle = trimOrNull(parsedContext.windowTitle, 1024);
        const pageUrl = trimOrNull(parsedContext.pageUrl, 4096);
        const userNote = trimOrNull(parsedContext.userNote, 16_384);
        const selectedText = trimOrNull(parsedContext.selectedText, 65_536);
        const axText = trimOrNull(parsedContext.axText, 65_536);

        const rawTitle = form.get('title');
        const title = (typeof rawTitle === 'string' ? rawTitle.trim() : '').slice(0, 200) || appName || 'Screen Context';

        const captureId = pid('cap');
        const kind: capturesRepo.CaptureKind = imageFile ? 'image' : 'note';
        const contentType = imageFile ? imageType : 'text/markdown';
        const ext = imageFile ? imageExt : 'md';
        const r2Key = captureKey({ userId: actor.userId, captureId, ext });

        let bytes = 0;
        let transcript: string | null = null;
        let transcriptStatus: capturesRepo.TranscriptStatus = 'none';
        let contextMd: string;

        try {
          if (imageFile) {
            const imageBytes = new Uint8Array(await imageFile.arrayBuffer());
            bytes = imageBytes.byteLength;
            await putObject(r2Key, imageBytes, contentType);

            if (isSupportedImageType(contentType)) {
              try {
                const visual = await extractVisualText({ image: imageBytes, mediaType: contentType });
                if (!visual.empty && visual.text.trim()) {
                  transcript = visual.text.trim();
                  transcriptStatus = 'complete';
                }
              } catch (err) {
                console.warn('[screen-context] visual text extraction skipped', err);
              }
            }
            contextMd = buildCaptureContextMd({
              title,
              capturedAt: createdAt,
              appName,
              bundleId,
              windowTitle,
              pageUrl,
              userNote,
              selectedText,
              axText,
              transcript,
            });
          } else {
            contextMd = buildCaptureContextMd({
              title,
              capturedAt: createdAt,
              appName,
              bundleId,
              windowTitle,
              pageUrl,
              userNote,
              selectedText,
              axText,
            });
            const encoded = new TextEncoder().encode(contextMd);
            bytes = encoded.byteLength;
            transcript = contextMd;
            transcriptStatus = 'complete';
            await putObject(r2Key, encoded, contentType);
          }
        } catch (err) {
          console.warn('[screen-context] R2 upload failed', err);
          await deleteObject(r2Key).catch((cause: unknown) =>
            console.warn('[screen-context] orphan cleanup failed', r2Key, cause),
          );
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          return Response.json({ error: 'upload interrupted' }, { status: 400 });
        }

        const onCreated = async (id: string) => {
          await publishSync(actor.userId, actor.deviceId);
          await emitWebhookEvent(
            webhookEnv(),
            actor.userId,
            'capture.created',
            webhookItem({ id, kind, title, createdAt }),
          );
        };

        const embedText = buildCaptureEmbeddingText({
          title,
          appName,
          windowTitle,
          pageUrl,
          userNote,
          selectedText,
          axText,
          transcript,
        });
        const finishPostCreate = async (id: string) => {
          try {
            await indexCaptureEmbeddings(db, {
              captureId: id,
              userId: actor.userId,
              createdAt,
              text: embedText,
            });
          } catch (err) {
            console.warn('[screen-context] indexing error ignored', id, err);
          }
          try {
            await onCreated(id);
          } catch (err) {
            console.warn('[screen-context] post-create notification failed', id, err);
          }
        };

        let savedId: string;
        try {
          savedId = await capturesRepo.create(db, {
            id: captureId,
            userId: actor.userId,
            kind,
            captureMode: 'context_snapshot',
            source: 'desktop',
            title,
            r2Key,
            contentType,
            bytes,
            width: imageFile ? (parsedContext.width ?? null) : null,
            height: imageFile ? (parsedContext.height ?? null) : null,
            transcript,
            transcriptStatus,
            appName,
            bundleId,
            windowTitle,
            pageUrl,
            selectedText,
            axText,
            userNote,
            contextMd,
            clientCaptureId: clientId.data,
            deviceId: actor.deviceId ?? null,
            createdAt,
          });
        } catch (error) {
          const winner = await capturesRepo.getByClientId(db, {
            userId: actor.userId,
            clientCaptureId: clientId.data,
          });
          if (winner?.id === captureId) {
            await finishPostCreate(captureId);
            return Response.json({ id: captureId }, { status: 201 });
          }
          await deleteObject(r2Key).catch((cause: unknown) =>
            console.warn('[screen-context] orphan cleanup failed', r2Key, cause),
          );
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          if (winner) return Response.json({ id: winner.id, idempotent: true });
          throw error;
        }

        await finishPostCreate(savedId);
        return Response.json({ id: savedId }, { status: 201 });
      },
    },
  },
});

async function indexCaptureEmbeddings(
  db: ReturnType<typeof getDb>,
  args: { captureId: string; userId: string; createdAt: number; text: string },
) {
  const trimmed = args.text.trim();
  if (!trimmed) return;
  try {
    const { env } = getCloudflareContext();
    const vectorize = (env as { VECTORIZE?: VectorizeIndex }).VECTORIZE;
    const creditEnv = env as CreditEnv;
    if (!vectorize || !creditEnv.AI) return;

    const chunks = chunkText(trimmed, 2_000).slice(0, 16);
    if (!chunks.length) return;

    const vectors = await embedTexts(createAiRunner(creditEnv, 'library-embedding'), chunks);
    const vectorRows = vectors.map((values, chunkIdx) => ({
      id: `${args.captureId}__${chunkIdx}`,
      values,
      metadata: {
        userId: args.userId,
        sourceType: 'capture',
        sourceId: args.captureId,
        chunkIdx,
      },
    }));

    await vectorize.upsert(vectorRows);
    await runBatched(
      db,
      chunks.map((chunk, chunkIdx) =>
        db.insert(embeddings).values({
          id: vectorRows[chunkIdx].id,
          userId: args.userId,
          sourceType: 'capture',
          sourceId: args.captureId,
          chunkIdx,
          contentExcerpt: chunk.slice(0, 280),
          createdAt: args.createdAt,
        }),
      ),
    );
  } catch (err) {
    console.warn('[screen-context] vector indexing skipped', args.captureId, err);
  }
}
