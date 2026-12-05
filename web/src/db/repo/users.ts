import { openUserKeys, sealSecret } from '@/server/secret-box';
import { eq } from 'drizzle-orm';
import type { AppDb } from '../client';
import { pid } from '../ids';
import { users } from '../schema';
import { parseVocabulary } from '@/lib/transcription/vocabulary';
import { AUTO_LANGUAGE, spokenLanguages } from '@/lib/transcription/language';
import { trackEvent } from '../../server/observability';

export async function ensureClerkUser(
  db: AppDb,
  args: { clerkUserId: string; email?: string; displayName?: string; phoneNumber?: string },
): Promise<typeof users.$inferSelect> {
  const existing = await db
    .select()
    .from(users)
    .where(eq(users.clerkUserId, args.clerkUserId))
    .limit(1);
  const now = Date.now();
  if (existing[0]) {
    const next = {
      email: existing[0].email ?? args.email ?? null,
      displayName: existing[0].displayName ?? args.displayName ?? null,
      phoneNumber: existing[0].phoneNumber ?? args.phoneNumber ?? null,
    };
    const changed =
      next.email !== existing[0].email ||
      next.displayName !== existing[0].displayName ||
      next.phoneNumber !== existing[0].phoneNumber;
    if (changed) {
      await db.update(users).set({ ...next, updatedAt: now }).where(eq(users.id, existing[0].id));
      return { ...existing[0], ...next, updatedAt: now };
    }
    return existing[0];
  }
  const id = pid('user');
  await db.insert(users).values({
    id,
    clerkUserId: args.clerkUserId,
    email: args.email,
    displayName: args.displayName,
    phoneNumber: args.phoneNumber,
    defaultTranscriptionEngine: 'whisper',
    defaultLanguage: AUTO_LANGUAGE,
    // Recaps are on for new accounts; the column's SQL default is false (see schema.ts).
    emailRecaps: true,
    isAnonymous: false,
    createdAt: now,
    updatedAt: now,
  });
  const created = (await db.select().from(users).where(eq(users.id, id)).limit(1))[0];
  trackEvent(id, 'user_signed_up');
  return created;
}

export async function getByClerkId(db: AppDb, clerkUserId: string) {
  const rows = await db
    .select()
    .from(users)
    .where(eq(users.clerkUserId, clerkUserId))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateByoKeys(
  db: AppDb,
  userId: string,
  args: {
    anthropicKey?: string | null;
    openaiKey?: string | null;
    geminiKey?: string | null;
    deepgramKey?: string | null;
    openRouterKey?: string | null;
  },
) {
  const now = Date.now();
  const clean = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const patch: Partial<typeof users.$inferInsert> = { updatedAt: now };
  if (args.anthropicKey !== undefined) patch.byoAnthropicKey = await sealSecret(clean(args.anthropicKey));
  if (args.openaiKey !== undefined) patch.byoOpenAiKey = await sealSecret(clean(args.openaiKey));
  if (args.geminiKey !== undefined) patch.byoGeminiKey = await sealSecret(clean(args.geminiKey));
  if (args.deepgramKey !== undefined) patch.byoDeepgramKey = await sealSecret(clean(args.deepgramKey));
  if (args.openRouterKey !== undefined) {
    const key = clean(args.openRouterKey);
    patch.byoOpenRouterKey = await sealSecret(key);
    patch.byoOpenRouterConnectedAt = key ? now : null;
    patch.openRouterPkceVerifier = null;
  }
  await db.update(users).set(patch).where(eq(users.id, userId));
}

export async function setOpenRouterPkceVerifier(
  db: AppDb,
  userId: string,
  verifier: string,
) {
  await db
    .update(users)
    .set({ openRouterPkceVerifier: verifier, updatedAt: Date.now() })
    .where(eq(users.id, userId));
}

export async function setOpenRouterConnection(db: AppDb, userId: string, key: string) {
  const now = Date.now();
  await db
    .update(users)
    .set({
      byoOpenRouterKey: await sealSecret(key),
      byoOpenRouterConnectedAt: now,
      openRouterPkceVerifier: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

export async function clearOpenRouterConnection(db: AppDb, userId: string) {
  await db
    .update(users)
    .set({
      byoOpenRouterKey: null,
      byoOpenRouterConnectedAt: null,
      openRouterPkceVerifier: null,
      updatedAt: Date.now(),
    })
    .where(eq(users.id, userId));
}

export async function updateProfile(
  db: AppDb,
  userId: string,
  args: {
    displayName?: string;
    companyName?: string | null;
    role?: string | null;
    phoneNumber?: string | null;
  },
) {
  const patch: Partial<typeof users.$inferInsert> = { updatedAt: Date.now() };
  if (args.displayName !== undefined) patch.displayName = args.displayName;
  if (args.companyName !== undefined) patch.companyName = args.companyName;
  if (args.role !== undefined) patch.role = args.role;
  if (args.phoneNumber !== undefined) patch.phoneNumber = args.phoneNumber;
  await db.update(users).set(patch).where(eq(users.id, userId));
}

export async function markOnboarded(db: AppDb, userId: string) {
  const now = Date.now();
  await db
    .update(users)
    .set({ onboardingCompletedAt: now, updatedAt: now })
    .where(eq(users.id, userId));
}

export async function getById(db: AppDb, userId: string) {
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return rows[0] ? openUserKeys(rows[0]) : null;
}

export interface TranscriptionPrefs {
  /** A Whisper language code, or `auto` to let Whisper detect it. */
  language: string;
  /** Words to recognize as the user spells them. */
  vocabulary: string[];
  /** The languages the user speaks, most used first; empty to detect any. */
  spoken: string[];
}

export async function transcriptionPrefs(db: AppDb, userId: string): Promise<TranscriptionPrefs> {
  const rows = await db
    .select({
      defaultLanguage: users.defaultLanguage,
      customVocabularyJson: users.customVocabularyJson,
      spokenLanguagesJson: users.spokenLanguagesJson,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return {
    language: rows[0]?.defaultLanguage || AUTO_LANGUAGE,
    vocabulary: parseVocabulary(rows[0]?.customVocabularyJson),
    spoken: rows[0] ? spokenLanguages(rows[0]) : [],
  };
}

export async function transcriptionLanguage(db: AppDb, userId: string): Promise<string> {
  return (await transcriptionPrefs(db, userId)).language;
}
