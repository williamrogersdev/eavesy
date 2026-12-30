import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { devices, users } from '@/db/schema';
import * as activityRepo from '@/db/repo/activity';
import * as usersRepo from '@/db/repo/users';
import {
  AUTO_LANGUAGE,
  isNotesLanguage,
  isTranscriptionLanguage,
  MAX_SPOKEN_LANGUAGES,
  normalizeSpokenLanguages,
  spokenLanguages,
} from '@/lib/transcription/language';
import { dictationStyle, isDictationStyle } from '@/lib/transcription/dictation-style';
import { MAX_TERM_LENGTH, MAX_VOCABULARY_TERMS, normalizeVocabulary, parseVocabulary } from '@/lib/transcription/vocabulary';
import { openUserKeys } from '@/server/secret-box';
import {
  ASSISTANT_EFFORTS,
  ASSISTANT_MODEL_CATALOG,
  DEFAULT_ASSISTANT_EFFORT,
  DEFAULT_ASSISTANT_MODEL,
  DEFAULT_NOTES_MODEL,
  currentModelId,
  isAssistantEffort,
  isAssistantModelId,
  isModelChoice,
  storedAssistantModel,
  storedNotesModel,
  MODEL_CHOICES,
} from '@/lib/ai/model-choice';
import { resolveIngestActor } from '@/server/device-auth';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { type EmailEnv, emailConfigured } from '@/server/email/resend';
import { companyDomain } from '@/server/email/meeting-notes';
import { waitUntil } from 'cloudflare:workers';
import { cleanNotetakerName, MAX_NOTETAKER_NAME, notetakerName } from '@/lib/meetings/capture-plan';
import { reconcileCalendarBots } from '@/server/meeting-bots/calendar-plan';
import type { MeetingBotsEnv } from '@/server/meeting-bots/control';
import { botsAvailable } from '@/server/meeting-bots/service';

/**
 * What the Mac app may change with its Keychain-stored paired device token;
 * the rest needs a web sign-in. BYO provider keys stay here so users can
 * configure OpenAI/Gemini/Anthropic/OpenRouter directly in Mac Settings -> Connections.
 */
const MAC_WRITABLE = new Set([
  'notesModel',
  'assistantModel',
  'assistantEffort',
  'byoAnthropicKey',
  'byoOpenAiKey',
  'byoGeminiKey',
  'byoOpenRouterKey',
  'spokenLanguages',
  'customVocabulary',
  'dictationStyle',
  'dictationForAgents',
  'dictationAttachTranscript',
  'meetingCaptureDefault',
  'notetakerName',
]);

function isCleanApiKey(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  return true;
}

const optionalApiKey = z.string().trim().min(1).max(250).refine(isCleanApiKey, 'invalid key').nullable().optional();

const updateSchema = z.object({
  displayName: z.string().max(100).optional(),
  companyName: z.string().max(120).nullable().optional(),
  role: z.string().max(60).nullable().optional(),
  phoneNumber: z.string().max(40).nullable().optional(),
  defaultTranscriptionEngine: z.literal('whisper').optional(),
  defaultLanguage: z.string().refine(isTranscriptionLanguage, 'unsupported language').optional(),
  notesLanguage: z.string().refine(isNotesLanguage, 'unsupported language').nullable().optional(),
  /** A model from `MODEL_CHOICES`; null goes back to Eavesy's default. */
  notesModel: z.string().transform(currentModelId).refine(isModelChoice, 'unsupported model').nullable().optional(),
  assistantModel: z.string().transform(currentModelId).refine(isAssistantModelId, 'unsupported model').nullable().optional(),
  assistantEffort: z.enum(ASSISTANT_EFFORTS).nullable().optional(),
  spokenLanguages: z.array(z.string().max(12)).max(MAX_SPOKEN_LANGUAGES * 2).optional(),
  byoAnthropicKey: optionalApiKey,
  byoOpenAiKey: optionalApiKey,
  byoGeminiKey: optionalApiKey,
  byoOpenRouterKey: optionalApiKey,
  dictationStyle: z.string().refine(isDictationStyle, 'unsupported style').optional(),
  dictationForAgents: z.boolean().optional(),
  dictationAttachTranscript: z.boolean().optional(),
  emailRecaps: z.boolean().optional(),
  emailRecapTranscript: z.boolean().optional(),
  shareNotesOffer: z.boolean().optional(),
  shareNotesScope: z.enum(['everyone', 'domain']).optional(),
  shareNotesAuto: z.boolean().optional(),
  meetingCaptureDefault: z.enum(['mac', 'notetaker', 'both']).optional(),
  /** Empty or null goes back to "<name>'s Notetaker". */
  notetakerName: z.string().max(MAX_NOTETAKER_NAME * 2).nullable().optional(),
  customVocabulary: z.array(z.string().max(MAX_TERM_LENGTH * 2)).max(MAX_VOCABULARY_TERMS * 2).optional(),
});

export const Route = createFileRoute('/api/me')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const db = getDb();
        const [u, [macDevice]] = await Promise.all([
          actor.user ? openUserKeys(actor.user) : usersRepo.getById(db, actor.userId),
          db.batch([
            db
              .select({ id: devices.id })
              .from(devices)
              .where(and(eq(devices.userId, actor.userId), eq(devices.platform, 'macos')))
              .limit(1),
          ]),
        ]);
        if (!u) return Response.json({ error: 'not found' }, { status: 404 });
        return Response.json({
          id: u.id,
          email: u.email,
          displayName: u.displayName,
          companyName: u.companyName,
          role: u.role,
          phoneNumber: u.phoneNumber,
          isAnonymous: u.isAnonymous,
          onboardingCompleted: !!u.onboardingCompletedAt,
          defaultTranscriptionEngine: 'whisper',
          defaultLanguage: u.defaultLanguage,
          notesLanguage: u.notesLanguage ?? null,
          // The choice (null: the default), what the default is, and what can be chosen.
          notesModel: storedNotesModel(u.notesModel),
          assistantModel: storedAssistantModel(u.assistantModel),
          assistantEffort: isAssistantEffort(u.assistantEffort) ? u.assistantEffort : null,
          defaultNotesModel: DEFAULT_NOTES_MODEL,
          defaultAssistantModel: DEFAULT_ASSISTANT_MODEL,
          defaultAssistantEffort: DEFAULT_ASSISTANT_EFFORT,
          modelChoices: MODEL_CHOICES,
          assistantModelCatalog: ASSISTANT_MODEL_CATALOG,
          spokenLanguages: spokenLanguages(u),
          customVocabulary: parseVocabulary(u.customVocabularyJson),
          dictationStyle: dictationStyle(u.dictationStyle),
          dictationForAgents: u.dictationForAgents,
          dictationAttachTranscript: u.dictationAttachTranscript,
          emailRecaps: u.emailRecaps,
          emailRecapTranscript: u.emailRecapTranscript,
          shareNotesOffer: u.shareNotesOffer,
          shareNotesScope: u.shareNotesScope,
          shareNotesAuto: u.shareNotesAuto,
          companyDomain: companyDomain(u.email),
          emailRecapsAvailable: emailConfigured(getCloudflareContext<EmailEnv>().env),
          meetingCaptureDefault: u.meetingCaptureDefault,
          // The name typed in Settings (null: none), and the one the Notetaker joins under.
          notetakerName: u.notetakerName,
          notetakerJoinsAs: notetakerName(u.notetakerName, u.displayName),
          notetakerAvailable: botsAvailable(getCloudflareContext<MeetingBotsEnv>().env),
          hasAnthropicKey: !!u.byoAnthropicKey,
          anthropicKeyHint: maskedHint(u.byoAnthropicKey),
          hasOpenAiKey: !!u.byoOpenAiKey,
          openAiKeyHint: maskedHint(u.byoOpenAiKey),
          hasGeminiKey: !!u.byoGeminiKey,
          geminiKeyHint: maskedHint(u.byoGeminiKey),
          hasOpenRouterKey: !!u.byoOpenRouterKey,
          openRouterKeyHint: maskedHint(u.byoOpenRouterKey),
          openRouterConnectedAt: u.byoOpenRouterConnectedAt ?? null,
          hasMac: macDevice.length > 0,
        });
      },

      PATCH: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const parsedBody = updateSchema.safeParse(await request.json().catch(() => null));
        if (!parsedBody.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const body = parsedBody.data;
        const db = getDb();
        const fromMac = 'deviceId' in actor;
        if (fromMac && Object.keys(body).some((key) => !MAC_WRITABLE.has(key))) {
          return Response.json({ error: 'sign_in_on_web' }, { status: 403 });
        }
        if ('byoAnthropicKey' in body || 'byoOpenAiKey' in body || 'byoGeminiKey' in body || 'byoOpenRouterKey' in body) {
          await usersRepo.updateByoKeys(db, actor.userId, {
            ...(body.byoAnthropicKey !== undefined ? { anthropicKey: body.byoAnthropicKey } : {}),
            ...(body.byoOpenAiKey !== undefined ? { openaiKey: body.byoOpenAiKey } : {}),
            ...(body.byoGeminiKey !== undefined ? { geminiKey: body.byoGeminiKey } : {}),
            ...(body.byoOpenRouterKey !== undefined ? { openRouterKey: body.byoOpenRouterKey } : {}),
          });
        }
        const patch: Partial<typeof users.$inferInsert> = { updatedAt: Date.now() };
        if (body.displayName !== undefined) patch.displayName = body.displayName;
        if (body.companyName !== undefined) patch.companyName = body.companyName;
        if (body.role !== undefined) patch.role = body.role;
        if (body.phoneNumber !== undefined) patch.phoneNumber = body.phoneNumber;
        if (body.defaultTranscriptionEngine) patch.defaultTranscriptionEngine = body.defaultTranscriptionEngine;
        if (body.defaultLanguage) patch.defaultLanguage = body.defaultLanguage;
        if (body.notesLanguage !== undefined) patch.notesLanguage = body.notesLanguage;
        if (body.notesModel !== undefined) patch.notesModel = body.notesModel;
        if (body.assistantModel !== undefined) {
          patch.assistantModel = body.assistantModel?.toLowerCase().startsWith('openrouter:')
            ? body.assistantModel.trim().toLowerCase()
            : body.assistantModel;
        }
        if (body.assistantEffort !== undefined) patch.assistantEffort = body.assistantEffort;
        if (body.spokenLanguages) {
          const spoken = normalizeSpokenLanguages(body.spokenLanguages);
          patch.spokenLanguagesJson = spoken.length > 0 ? JSON.stringify(spoken) : null;
          patch.defaultLanguage = AUTO_LANGUAGE;
        }
        if (body.dictationStyle) patch.dictationStyle = body.dictationStyle === 'natural' ? null : body.dictationStyle;
        if (body.dictationForAgents !== undefined) patch.dictationForAgents = body.dictationForAgents;
        if (body.dictationAttachTranscript !== undefined) patch.dictationAttachTranscript = body.dictationAttachTranscript;
        if (body.emailRecaps !== undefined) {
          // Recaps go to the account's own address, so a guest account has nowhere to send them.
          const [owner] = await db.select({ email: users.email, isAnonymous: users.isAnonymous }).from(users).where(eq(users.id, actor.userId)).limit(1);
          if (body.emailRecaps && (owner?.isAnonymous || !owner?.email)) {
            return Response.json({ error: 'Add an email address to your account to get recaps.' }, { status: 400 });
          }
          patch.emailRecaps = body.emailRecaps;
          // The owner's own choice: remembered so no later default switches it back.
          patch.emailRecapsSetAt = Date.now();
          patch.emailRecapsOffReason = body.emailRecaps ? null : 'user';
          patch.emailRecapsNoticePending = false;
        }
        if (body.emailRecapTranscript !== undefined) patch.emailRecapTranscript = body.emailRecapTranscript;
        if (body.shareNotesOffer !== undefined) patch.shareNotesOffer = body.shareNotesOffer;
        if (body.shareNotesScope !== undefined) patch.shareNotesScope = body.shareNotesScope;
        if (body.shareNotesAuto !== undefined) patch.shareNotesAuto = body.shareNotesAuto;
        if (body.meetingCaptureDefault) patch.meetingCaptureDefault = body.meetingCaptureDefault;
        if (body.notetakerName !== undefined) patch.notetakerName = cleanNotetakerName(body.notetakerName);
        if (body.customVocabulary) {
          const vocabulary = normalizeVocabulary(body.customVocabulary);
          patch.customVocabularyJson = vocabulary.length > 0 ? JSON.stringify(vocabulary) : null;
        }
        await db.update(users).set(patch).where(eq(users.id, actor.userId));
        // A new default (or name) changes which meetings get the Notetaker, and what it's called.
        if (body.meetingCaptureDefault || body.notetakerName !== undefined || body.displayName !== undefined) {
          const botEnv = getCloudflareContext<MeetingBotsEnv>().env;
          if (botsAvailable(botEnv)) waitUntil(reconcileCalendarBots(db, botEnv, actor.userId).catch((error: unknown) => console.error('[me] notetaker plan', error)));
        }
        await activityRepo.log(db, { userId: actor.userId, eventType: 'settings.update' });
        return Response.json({ ok: true });
      },
    },
  },
});

function maskedHint(key: string | null | undefined): string | null {
  if (!key) return null;
  return key.length > 4 ? `••••${key.slice(-4)}` : '••••';
}
