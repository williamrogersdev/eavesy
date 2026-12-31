import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    clerkUserId: text('clerk_user_id'),
    email: text('email'),
    displayName: text('display_name'),
    byoAnthropicKey: text('byo_anthropic_key'),
    byoOpenAiKey: text('byo_openai_key'),
    byoGeminiKey: text('byo_gemini_key'),
    byoDeepgramKey: text('byo_deepgram_key'),
    byoOpenRouterKey: text('byo_openrouter_key'),
    byoOpenRouterConnectedAt: integer('byo_openrouter_connected_at'),
    openRouterPkceVerifier: text('openrouter_pkce_verifier'),
    defaultTranscriptionEngine: text('default_transcription_engine', {
      enum: ['whisper', 'deepgram'],
    })
      .notNull()
      // Historical SQL default retained to avoid a destructive users-table
      // rebuild; every application-level insert explicitly writes `whisper`.
      .default('deepgram'),
    defaultLanguage: text('default_language').notNull().default('en'),
    /** Words to recognize as spelled here (names, jargon), as a JSON array of strings. */
    customVocabularyJson: text('custom_vocabulary_json'),
    /** The languages the user speaks in recordings, as a JSON array of Whisper codes, most used first. */
    spokenLanguagesJson: text('spoken_languages_json'),
    /** The language notes are written in and transcripts translate to; null keeps the meeting's own. */
    notesLanguage: text('notes_language'),
    /** The model that writes meeting notes and answers questions about a meeting (`MODEL_CHOICES`); null is Eavesy's default. */
    notesModel: text('notes_model'),
    /** The model Eavesy's assistant runs on (`MODEL_CHOICES` or provider-prefixed BYOK model); null is Eavesy's default. */
    assistantModel: text('assistant_model'),
    /** Reasoning effort for Eavesy's assistant (`low`, `medium`, `high`); null uses default. */
    assistantEffort: text('assistant_effort'),
    /** How dictations are rewritten before they are typed (see `DICTATION_STYLES`); null keeps the speaker's own words. */
    dictationStyle: text('dictation_style'),
    /** Whether dictations are structured as a prompt for an AI agent, in addition to their tone. */
    dictationForAgents: integer('dictation_for_agents', { mode: 'boolean' }).notNull().default(false),
    /** Whether a dictation rewritten as an AI prompt carries the full transcript below it. Off unless turned on. */
    dictationAttachTranscript: integer('dictation_attach_transcript', { mode: 'boolean' }).notNull().default(false),
    /**
     * Whether a recap of each finished meeting is emailed to the account's own address.
     * On for new accounts: the SQL default stays false to avoid a users-table
     * rebuild, and every insert of a signed-in account writes true.
     */
    emailRecaps: integer('email_recaps', { mode: 'boolean' }).notNull().default(false),
    /** Whether that recap carries the transcript as a text attachment (and so do notes sent to attendees). */
    emailRecapTranscript: integer('email_recap_transcript', { mode: 'boolean' }).notNull().default(false),
    /** When the owner last turned recaps on or off themselves; null if they never have. */
    emailRecapsSetAt: integer('email_recaps_set_at'),
    /** Why recaps are off: the owner turned them off, or a spam complaint did. Migrations never turn these back on. */
    emailRecapsOffReason: text('email_recaps_off_reason', { enum: ['user', 'complaint'] }),
    /** When Eavesy (not the owner) switched recaps on for an existing account. */
    emailRecapsAutoEnabledAt: integer('email_recaps_auto_enabled_at'),
    /** The next recap says recaps were switched on for them, with a link to turn them off. */
    emailRecapsNoticePending: integer('email_recaps_notice_pending', { mode: 'boolean' }).notNull().default(false),
    /** Secret in the one-click "turn off recaps" link; made when first needed. */
    emailRecapsOffToken: text('email_recaps_off_token'),
    /** Whether recaps and meeting pages offer "Send to everyone". */
    shareNotesOffer: integer('share_notes_offer', { mode: 'boolean' }).notNull().default(true),
    /** Who notes may be sent to: anyone, or only addresses on the owner's own domain. */
    shareNotesScope: text('share_notes_scope', { enum: ['everyone', 'domain'] }).notNull().default('everyone'),
    /** Send notes to the allowed attendees straight after the owner's recap, without asking. */
    shareNotesAuto: integer('share_notes_auto', { mode: 'boolean' }).notNull().default(false),
    /**
     * How calendar meetings are captured unless chosen meeting by meeting:
     * `mac` records on the Mac (no bot), `notetaker` sends the Notetaker bot,
     * `both` does both (Mac audio, the bot's speaker names and chat).
     */
    meetingCaptureDefault: text('meeting_capture_default', { enum: ['mac', 'notetaker', 'both'] }).notNull().default('mac'),
    /** The name the Notetaker joins calls under; null means "<display name>'s Notetaker". */
    notetakerName: text('notetaker_name'),
    isAnonymous: integer('is_anonymous', { mode: 'boolean' }).notNull().default(false),
    anonymousSessionToken: text('anonymous_session_token'),
    companyName: text('company_name'),
    role: text('role'),
    phoneNumber: text('phone_number'),
    onboardingCompletedAt: integer('onboarding_completed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('users_clerk_user_id_uq').on(t.clerkUserId),
    uniqueIndex('users_anonymous_token_uq').on(t.anonymousSessionToken),
    uniqueIndex('users_recaps_off_token_uq').on(t.emailRecapsOffToken),
    index('users_email_idx').on(t.email),
    index('users_created_idx').on(t.createdAt),
    index('users_onboarded_idx').on(t.onboardingCompletedAt),
    index('users_byo_keys_idx')
      .on(t.id)
      .where(
        sql`byo_anthropic_key IS NOT NULL OR byo_openai_key IS NOT NULL OR byo_gemini_key IS NOT NULL OR byo_deepgram_key IS NOT NULL OR byo_openrouter_key IS NOT NULL`,
      ),
  ],
);

// Retained for history and unused: billing was removed and nothing reads or writes
// this table. Rows are kept; account deletion still clears them because of the
// user_id foreign key.
export const subscriptions = sqliteTable(
  'subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => users.id),
    plan: text('plan', { enum: ['free', 'pro', 'team'] }).notNull().default('free'),
    status: text('status', {
      enum: ['none', 'active', 'trialing', 'past_due', 'canceled', 'incomplete'],
    })
      .notNull()
      .default('none'),
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    stripePriceId: text('stripe_price_id'),
    seats: integer('seats').notNull().default(1),
    currentPeriodEnd: integer('current_period_end'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('subscriptions_stripe_customer_idx').on(t.stripeCustomerId),
    index('subscriptions_stripe_sub_idx').on(t.stripeSubscriptionId),
  ],
);

export const meetings = sqliteTable(
  'meetings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    contextBlurb: text('context_blurb'),
    startedAt: integer('started_at').notNull(),
    /** When the device says recording began, if earlier than `startedAt` (a session created after a spell offline). Null: `startedAt`. */
    recordedAt: integer('recorded_at'),
    endedAt: integer('ended_at'),
    // When the first transcript line was stored; drives the latency metric.
    firstTranscriptAt: integer('first_transcript_at'),
    durationSec: integer('duration_sec'),
    source: text('source', {
      enum: ['desktop', 'web', 'public', 'ios', 'android', 'import', 'bot'],
    }).notNull(),
    platform: text('platform', {
      enum: ['zoom', 'meet', 'teams', 'in-person', 'phone', 'other'],
    }),
    language: text('language').notNull().default('en'),
    audioR2Key: text('audio_r2_key'),
    audioBytes: integer('audio_bytes'),
    audioDurationSec: integer('audio_duration_sec'),
    audioFormat: text('audio_format', { enum: ['m4a', 'opus', 'wav', 'mp3', 'webm'] }),
    calendarEventId: text('calendar_event_id'),
    /** `meeting` when the device recorded it as a meeting (the Mac's Meeting button, the phone's Record for a calendar event). Null: a voice note, or unknown. */
    kind: text('kind', { enum: ['meeting'] }),
    folderId: text('folder_id'),
    status: text('status', {
      enum: ['recording', 'queued', 'uploading', 'processing', 'complete', 'failed'],
    }).notNull(),
    statusError: text('status_error'),
    shareSlug: text('share_slug'),
    shareExpiresAt: integer('share_expires_at'),
    expiresAt: integer('expires_at'),
    localFolderSlug: text('local_folder_slug'),
    deviceId: text('device_id'),
    clientSessionId: text('client_session_id'),
    rollingNotesAt: integer('rolling_notes_at'),
    /** When a job claimed the final summary, so two jobs never both call the model. */
    summaryClaimedAt: integer('summary_claimed_at'),
    speakerNamesJson: text('speaker_names_json'),
    summaryOverrideMd: text('summary_override_md'),
    transcriptOverrideMd: text('transcript_override_md'),
    agentTranscriptMd: text('agent_transcript_md'),
    transcriptKind: text('transcript_kind', { enum: ['solo', 'conversation'] }),
    localFilesUpdatedAt: integer('local_files_updated_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    index('meetings_user_started_idx').on(t.userId, t.startedAt),
    index('meetings_status_updated_idx').on(t.status, t.updatedAt),
    index('meetings_created_idx').on(t.createdAt),
    index('meetings_started_idx').on(t.startedAt),
    index('meetings_user_created_idx').on(t.userId, t.createdAt),
    index('meetings_deleted_idx').on(t.deletedAt).where(sql`deleted_at IS NOT NULL`),
    uniqueIndex('meetings_client_session_uq').on(t.clientSessionId),
    index('meetings_expires_idx').on(t.expiresAt),
    uniqueIndex('meetings_share_slug_uq').on(t.shareSlug),
    index('meetings_folder_idx').on(t.folderId).where(sql`folder_id IS NOT NULL`),
  ],
);

export const meetingSegments = sqliteTable(
  'meeting_segments',
  {
    id: text('id').primaryKey(),
    meetingId: text('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
    track: text('track', { enum: ['mixed', 'mic', 'system'] }).notNull().default('mixed'),
    activeMs: integer('active_ms'),
    r2Key: text('r2_key').notNull(),
    bytes: integer('bytes').notNull(),
    offsetMs: integer('offset_ms').notNull(),
    durationMs: integer('duration_ms').notNull(),
    transcribeStatus: text('transcribe_status', {
      enum: ['pending', 'processing', 'complete', 'failed'],
    })
      .notNull()
      .default('pending'),
    transcribeClaimedAt: integer('transcribe_claimed_at'),
    /** Set each time this segment's lines are written; the live transcript cursor. */
    transcribedAt: integer('transcribed_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('meeting_segments_meeting_idx_track_uq').on(t.meetingId, t.idx, t.track),
    index('meeting_segments_meeting_idx').on(t.meetingId, t.idx),
    index('meeting_segments_processing_idx')
      .on(t.transcribeClaimedAt)
      .where(sql`${t.transcribeStatus} = 'processing'`),
    // The recovery sweep's other half: segments whose transcription job was never queued.
    index('meeting_segments_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.transcribeStatus} = 'pending'`),
    index('meeting_segments_transcribed_idx')
      .on(t.meetingId, t.transcribedAt)
      .where(sql`${t.transcribedAt} IS NOT NULL`),
  ],
);

/**
 * Pictures attached to a meeting at a moment in it: Snapshots the Mac app took
 * of a shared screen (slides, charts, designs) and screenshots taken during the
 * recording. The image is in R2 at `r2Key` (under the meeting's prefix, so
 * deleting the meeting removes it); `offsetMs` is from the start of the
 * recording, the same clock as `transcript_segments.start_ms`. `caption*` is
 * for the vision step to fill in; null until then. See docs/MEETING-ATTACHMENTS.md.
 */
export const meetingAttachments = sqliteTable(
  'meeting_attachments',
  {
    id: text('id').primaryKey(),
    meetingId: text('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind', { enum: ['snapshot', 'screenshot'] }).notNull(),
    /** The uploader's name for it (`snapshot-000123456`): retries never double it. */
    clientName: text('client_name').notNull(),
    offsetMs: integer('offset_ms').notNull(),
    r2Key: text('r2_key').notNull(),
    contentType: text('content_type', { enum: ['image/jpeg', 'image/png'] }).notNull(),
    bytes: integer('bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    caption: text('caption'),
    captionModel: text('caption_model'),
    captionedAt: integer('captioned_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('meeting_attachments_meeting_client_uq').on(t.meetingId, t.clientName),
    index('meeting_attachments_meeting_offset_idx').on(t.meetingId, t.offsetMs),
    index('meeting_attachments_uncaptioned_idx')
      .on(t.createdAt)
      .where(sql`${t.captionedAt} IS NULL`),
  ],
);

export const meetingUploads = sqliteTable('meeting_uploads', {
  meetingId: text('meeting_id')
    .primaryKey()
    .references(() => meetings.id, { onDelete: 'cascade' }),
  uploadId: text('upload_id').notNull(),
  partSize: integer('part_size').notNull(),
  nextPartNumber: integer('next_part_number').notNull().default(1),
  etagsJson: text('etags_json').notNull().default('[]'),
  state: text('state', { enum: ['active', 'completing', 'complete', 'failed'] })
    .notNull()
    .default('active'),
  updatedAt: integer('updated_at').notNull(),
});

export const transcriptSegments = sqliteTable(
  'transcript_segments',
  {
    id: text('id').primaryKey(),
    meetingId: text('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    startMs: integer('start_ms').notNull(),
    endMs: integer('end_ms').notNull(),
    speakerId: text('speaker_id'),
    text: text('text').notNull(),
    rawText: text('raw_text'),
    confidence: real('confidence'),
    /** The language this line was heard in, as a Whisper code. */
    language: text('language'),
    isEdited: integer('is_edited', { mode: 'boolean' }).notNull().default(false),
    isFinal: integer('is_final', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [index('segments_meeting_start_idx').on(t.meetingId, t.startMs)],
);

/** A transcript line translated into another language, kept while the line's text is unchanged. */
export const transcriptTranslations = sqliteTable(
  'transcript_translations',
  {
    segmentId: text('segment_id')
      .notNull()
      .references(() => transcriptSegments.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    language: text('language').notNull(),
    sourceText: text('source_text').notNull(),
    text: text('text').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.segmentId, t.language] }),
    index('translations_meeting_language_idx').on(t.meetingId, t.language),
  ],
);

export const summaries = sqliteTable(
  'summaries',
  {
    id: text('id').primaryKey(),
    meetingId: text('meeting_id')
      .notNull()
      .unique()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    tldr: text('tldr').notNull(),
    decisionsJson: text('decisions_json').notNull().default('[]'),
    actionItemsJson: text('action_items_json').notNull().default('[]'),
    followUpsJson: text('follow_ups_json').notNull().default('[]'),
    openQuestionsJson: text('open_questions_json').notNull().default('[]'),
    topicsJson: text('topics_json').notNull().default('[]'),
    mentionsJson: text('mentions_json').notNull().default('[]'),
    chaptersJson: text('chapters_json').notNull().default('[]'),
    generatedByModel: text('generated_by_model').notNull(),
    templateId: text('template_id'),
    generatedAt: integer('generated_at').notNull(),
    userEditedAt: integer('user_edited_at'),
  },
);

export const userNotes = sqliteTable('user_notes', {
  meetingId: text('meeting_id')
    .primaryKey()
    .references(() => meetings.id, { onDelete: 'cascade' }),
  contentMd: text('content_md').notNull().default(''),
  updatedAt: integer('updated_at').notNull(),
});

export const dictations = sqliteTable(
  'dictations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    title: text('title').notNull(),
    transcript: text('transcript').notNull(),
    cleanedText: text('cleaned_text'),
    appliedTemplateId: text('applied_template_id'),
    targetApp: text('target_app'),
    durationSec: integer('duration_sec').notNull(),
    audioR2Key: text('audio_r2_key'),
    localFolderSlug: text('local_folder_slug'),
    createdAt: integer('created_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    index('dictations_user_created_idx').on(t.userId, t.createdAt),
    index('dictations_deleted_idx').on(t.deletedAt).where(sql`deleted_at IS NOT NULL`),
  ],
);

export const captures = sqliteTable(
  'captures',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind', { enum: ['image', 'video', 'audio', 'note'] }).notNull(),
    captureMode: text('capture_mode', {
      enum: ['screenshot', 'photo', 'webcam', 'screen', 'audio', 'note', 'context_snapshot'],
    }).notNull(),
    source: text('source', { enum: ['web', 'desktop', 'extension', 'ios'] })
      .notNull()
      .default('web'),
    title: text('title').notNull(),
    r2Key: text('r2_key').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    durationSec: integer('duration_sec'),
    width: integer('width'),
    height: integer('height'),
    transcript: text('transcript'),
    transcriptStatus: text('transcript_status', {
      enum: ['none', 'pending', 'processing', 'complete', 'failed'],
    })
      .notNull()
      .default('none'),
    transcriptError: text('transcript_error'),
    appName: text('app_name'),
    /**
     * For a note an assistant saved: the id of the connection (mcp_tokens.id) that saved it. It stays the
     * same when the connection is renamed or its OAuth token is renewed. Null on notes saved before this
     * column existed, whose owner is unknown, and on everything a person captured.
     */
    savedByConnectionId: text('saved_by_connection_id'),
    /**
     * 'person' on a note a person wrote in Eavesy (the web note composer). A web note with neither this
     * nor savedByConnectionId was saved before either was recorded, by the user or by an assistant:
     * which one is not known, and is never guessed.
     */
    noteAuthor: text('note_author'),
    bundleId: text('bundle_id'),
    windowTitle: text('window_title'),
    pageUrl: text('page_url'),
    selectedText: text('selected_text'),
    axText: text('ax_text'),
    userNote: text('user_note'),
    contextMd: text('context_md'),
    folderId: text('folder_id'),
    /** A note the project's other people read. Set when it is filed, never on anything but a note (server/project-sharing.ts). */
    shared: integer('shared', { mode: 'boolean' }).notNull().default(false),
    // Desktop uploads: the Mac's own id for the capture (so retries don't
    // duplicate it and other Macs file it under the same id) and the device it came from.
    clientCaptureId: text('client_capture_id'),
    deviceId: text('device_id'),
    // A small JPEG the uploading device cut itself, kept next to the original in R2.
    thumbR2Key: text('thumb_r2_key'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    index('captures_user_created_idx').on(t.userId, t.createdAt),
    // The note change feed and an edit's change time read notes by when they changed.
    index('captures_user_kind_updated_idx').on(t.userId, t.kind, t.updatedAt),
    uniqueIndex('captures_user_client_uq').on(t.userId, t.clientCaptureId),
    index('captures_deleted_idx').on(t.deletedAt).where(sql`deleted_at IS NOT NULL`),
    // The hourly sweep of note objects an edit left behind reads notes by when they changed, across accounts.
    index('captures_note_updated_idx').on(t.updatedAt).where(sql`kind = 'note'`),
  ],
);

// Cross-device "send to myself" inbox. Short text lives inline; files and
// oversized text live in R2 under users/{userId}/drops/.
export const drops = sqliteTable(
  'drops',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind', { enum: ['text', 'file'] }).notNull(),
    text: text('text'),
    // First few hundred chars, so list views never need to read R2.
    preview: text('preview'),
    r2Key: text('r2_key'),
    filename: text('filename'),
    contentType: text('content_type'),
    bytes: integer('bytes').notNull(),
    deviceLabel: text('device_label'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('drops_user_created_idx').on(t.userId, t.createdAt)],
);

export const promptTemplates = sqliteTable(
  'prompt_templates',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    description: text('description'),
    hotkey: text('hotkey'),
    systemPrompt: text('system_prompt').notNull(),
    appliesTo: text('applies_to', {
      enum: ['dictation', 'meeting', 'both'],
    }).notNull(),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [index('templates_user_idx').on(t.userId)],
);

/**
 * Text the user sends often, saved to paste from the panel or run as a slash
 * command through MCP. Unlike `prompt_templates`, which rewrite a capture,
 * these are sent as they are. `slug` is the command name, unique per account.
 */
export const savedPrompts = sqliteTable(
  'saved_prompts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    body: text('body').notNull(),
    useCount: integer('use_count').notNull().default(0),
    lastUsedAt: integer('last_used_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('saved_prompts_user_slug_uq').on(t.userId, t.slug)],
);

export const folders = sqliteTable(
  'folders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    parentId: text('parent_id'),
    sortOrder: integer('sort_order').notNull().default(0),
    about: text('about'),
    vocabularyJson: text('vocabulary_json').notNull().default('[]'),
    people: text('people'),
    matchJson: text('match_json').notNull().default('[]'),
    /** Dictation tone for this project (see `DICTATION_STYLES`); null uses the account's. */
    dictationStyle: text('dictation_style'),
    /** Whether dictations here are formatted for AI agents; null uses the account's. */
    dictationForAgents: integer('dictation_for_agents', { mode: 'boolean' }),
    /** Shared with this team: every member sees it and files into it. Null: only its creator (`user_id`). */
    teamId: text('team_id'),
    createdAt: integer('created_at'),
    updatedAt: integer('updated_at'),
  },
  (t) => [index('folders_user_idx').on(t.userId), index('folders_team_idx').on(t.teamId).where(sql`team_id IS NOT NULL`)],
);

export const speakers = sqliteTable(
  'speakers',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    voiceFingerprint: text('voice_fingerprint'), // base64-encoded
    meetingCount: integer('meeting_count').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('speakers_user_idx').on(t.userId)],
);

export const calendarConnections = sqliteTable(
  'calendar_connections',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    provider: text('provider', { enum: ['google', 'outlook'] }).notNull(),
    accountEmail: text('account_email').notNull(),
    refreshTokenEncrypted: text('refresh_token_encrypted').notNull(),
    lastSyncAt: integer('last_sync_at'),
    /** When a sync last ran, whatever came of it; `lastSyncAt` only moves on success. */
    lastAttemptAt: integer('last_attempt_at'),
    /** How that attempt went: `reconnect` means Google refused the grant. */
    lastSyncStatus: text('last_sync_status', { enum: ['ok', 'reconnect', 'failed'] }),
    /** The scopes Google granted, space-separated; null on rows from before they were kept. */
    scopes: text('scopes'),
    /** The account's calendars and which are synced (`StoredCalendar[]`); null until the list was read. */
    calendarsJson: text('calendars_json'),
  },
  (t) => [index('connections_user_idx').on(t.userId)],
);

export const calendarEvents = sqliteTable(
  'calendar_events',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    connectionId: text('connection_id')
      .notNull()
      .references(() => calendarConnections.id, { onDelete: 'cascade' }),
    providerEventId: text('provider_event_id').notNull(),
    title: text('title').notNull(),
    startsAt: integer('starts_at').notNull(),
    endsAt: integer('ends_at').notNull(),
    meetingUrl: text('meeting_url'),
    platform: text('platform'),
    participantsJson: text('participants_json').notNull().default('[]'),
    /** The invite's text as plain text (agenda, notes), capped; context for transcripts and notes. */
    description: text('description'),
    /** The Google calendar it came from; null on rows synced before several calendars were. */
    calendarId: text('calendar_id'),
    autoRecord: integer('auto_record', { mode: 'boolean' }).notNull().default(false),
    /** The user's choice for this meeting: record it, or skip it; null follows the Mac's "record all" setting. Superseded by `captureMode`, kept for older Mac apps. */
    recordChoice: text('record_choice', { enum: ['record', 'skip'] }),
    /** How to capture this meeting; null follows the account's `meetingCaptureDefault`. */
    captureMode: text('capture_mode', { enum: ['mac', 'notetaker', 'both', 'skip'] }),
    recordedMeetingId: text('recorded_meeting_id'),
  },
  (t) => [
    index('events_user_start_idx').on(t.userId, t.startsAt),
    uniqueIndex('events_connection_provider_uq').on(t.connectionId, t.providerEventId),
  ],
);

// Memory is a regular editable, synced note. No copy of its contents survives deletion.
export const agentMemories = sqliteTable('agent_memories', {
  captureId: text('capture_id').primaryKey().references(() => captures.id, { onDelete: 'cascade' }),
  category: text('category').notNull(),
});

export const mcpTokens = sqliteTable(
  'mcp_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    agentMode: text('agent_mode').notNull().default('recall'),
    agentActivity: text('agent_activity').notNull().default('[]'),
    tokenHash: text('token_hash').notNull(),
    name: text('name').notNull(),
    scopesJson: text('scopes_json').notNull().default('["read"]'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
    expiresAt: integer('expires_at'),
    pathAuthUsedAt: integer('path_auth_used_at'),
    /** Set when the connection came from OAuth: its access token is short-lived and doesn't slide. */
    clientId: text('client_id'),
    refreshHash: text('refresh_hash'),
    refreshExpiresAt: integer('refresh_expires_at'),
    /** Set when connecting a computer made it (server/computers.ts): which computer, its name, and which agent there. */
    computerId: text('computer_id'),
    computer: text('computer'),
    /** What that computer calls itself, when the person gave it another name. */
    computerHost: text('computer_host'),
    app: text('app'),
  },
  (t) => [
    index('mcp_tokens_user_idx').on(t.userId),
    uniqueIndex('mcp_tokens_hash_uq').on(t.tokenHash),
    uniqueIndex('mcp_tokens_refresh_hash_uq').on(t.refreshHash),
  ],
);

/** Where an account's events are POSTed, signed with `secret` (Standard Webhooks). */
export const webhookEndpoints = sqliteTable(
  'webhook_endpoints',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    url: text('url').notNull(),
    description: text('description').notNull().default(''),
    secret: text('secret').notNull(),
    eventsJson: text('events_json').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    disabledAt: integer('disabled_at'),
    disabledReason: text('disabled_reason'),
    lastAttemptAt: integer('last_attempt_at'),
    lastSuccessAt: integer('last_success_at'),
    lastStatus: integer('last_status'),
    lastError: text('last_error'),
    /** Events in a row that ran out of retries; the endpoint is turned off at WEBHOOK_DISABLE_AFTER. */
    failedEvents: integer('failed_events').notNull().default(0),
    /** The API key or MCP connection that added it, if not the web app: it sends only while that key works. */
    createdByTokenId: text('created_by_token_id'),
  },
  (t) => [index('webhook_endpoints_user_idx').on(t.userId)],
);

/**
 * A webhook event written in the same D1 batch as the change it reports, so
 * it outlives a worker that dies before queueing it. The writer queues it and
 * deletes the row; whatever is left is queued by the hourly sweep, under the
 * same event id (`id`), so a receiver can drop a second copy.
 */
export const webhookOutbox = sqliteTable(
  'webhook_outbox',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    dataJson: text('data_json').notNull(),
    createdAt: integer('created_at').notNull(),
    /** Sweeps that could not queue it. */
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [index('webhook_outbox_created_idx').on(t.createdAt)],
);

/** MCP clients registered through OAuth dynamic client registration. All are public (PKCE, no secret). */
export const oauthClients = sqliteTable('oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  redirectUrisJson: text('redirect_uris_json').notNull(),
  createdAt: integer('created_at').notNull(),
});

/** One-time OAuth authorization codes, stored hashed. */
export const oauthCodes = sqliteTable(
  'oauth_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    agentMode: text('agent_mode').notNull().default('recall'),
    clientId: text('client_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    scopesJson: text('scopes_json').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
  },
  (t) => [index('oauth_codes_expires_idx').on(t.expiresAt)],
);

export const activityLog = sqliteTable(
  'activity_log',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    eventType: text('event_type').notNull(),
    meetingId: text('meeting_id'),
    dictationId: text('dictation_id'),
    metadataJson: text('metadata_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('activity_user_created_idx').on(t.userId, t.createdAt),
    index('activity_event_created_idx').on(t.eventType, t.createdAt),
    index('activity_meeting_idx').on(t.meetingId),
  ],
);

export const devices = sqliteTable(
  'devices',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    platform: text('platform', { enum: ['macos', 'windows', 'linux', 'ios'] }).notNull(),
    rootFolderPath: text('root_folder_path').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('devices_user_idx').on(t.userId), index('devices_created_idx').on(t.createdAt)],
);

/**
 * What an agent on a remote MCP connection asked the user (`ask_human`) or told
 * them (`send_to_human`). A Mac with agent messages on picks each one up and
 * shows and speaks it; an answer goes back only to the call that asked. All
 * text here is the agent's and is shown and spoken, never run.
 */
export const agentMessages = sqliteTable(
  'agent_messages',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    /** The MCP connection that sent it. */
    mcpTokenId: text('mcp_token_id').notNull(),
    /** The connection's name when it was sent ("ChatGPT"), said before the message. */
    source: text('source').notNull(),
    kind: text('kind', { enum: ['send', 'ask'] }).notNull(),
    text: text('text').notNull(),
    spoken: text('spoken'),
    choicesJson: text('choices_json'),
    status: text('status', { enum: ['pending', 'delivered', 'answered', 'dismissed', 'timeout'] }).notNull(),
    answer: text('answer'),
    /** The Mac that showed it; no other Mac picks it up. */
    deviceId: text('device_id'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    resolvedAt: integer('resolved_at'),
    /** An ask's held call last said it's still waiting; an answer is taken only while it is. */
    heldAt: integer('held_at'),
  },
  (t) => [index('agent_messages_user_status_idx').on(t.userId, t.status, t.createdAt)],
);

/** Macs that are listening for agent messages, by when each last asked for them. */
export const agentListeners = sqliteTable(
  'agent_listeners',
  {
    deviceId: text('device_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    seenAt: integer('seen_at').notNull(),
  },
  (t) => [index('agent_listeners_user_idx').on(t.userId, t.seenAt)],
);

/** Macs whose owner lets cloud agents reach them (docs/plans/agent-architecture.md, Mac link). */
export const macLinks = sqliteTable(
  'mac_links',
  {
    deviceId: text('device_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    seenAt: integer('seen_at').notNull(),
    /** Its Eavesy is new enough to let cloud agents ask for its apps. */
    apps: integer('apps', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [index('mac_links_user_idx').on(t.userId, t.seenAt)],
);

/** What the Mac link carries: a check that a Mac answers, and the app tools of the same names. */
export const MAC_OPERATIONS = [
  'check',
  'mac_propose',
  'mac_status',
  'mac_wait',
  'mac_look',
  'mac_scroll',
  'mac_act',
  'mac_picture',
  'mac_click',
  'mac_key',
  'mac_point',
  'mac_stop',
] as const;

/**
 * What a cloud agent asked one of the user's Macs to do. One Mac takes it, once.
 * A `mac_propose` row stays on as the app task it started, and says which
 * connection and which Mac it belongs to.
 */
export const macRequests = sqliteTable(
  'mac_requests',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    /** The MCP connection that asked. */
    mcpTokenId: text('mcp_token_id').notNull(),
    /** The connection's name when it asked ("Claude"). */
    source: text('source').notNull(),
    operation: text('operation', { enum: MAC_OPERATIONS }).notNull(),
    status: text('status', { enum: ['pending', 'taken', 'done', 'failed'] }).notNull(),
    /** The Mac that took it, or the only one that may. */
    deviceId: text('device_id'),
    /** What the agent passed, and what the Mac answered: both gone once the answer is read. */
    argsJson: text('args_json'),
    resultJson: text('result_json'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('mac_requests_user_status_idx').on(t.userId, t.status, t.createdAt)],
);

/**
 * What an agent said about something it got over MCP: a typo, something that
 * doesn't make sense, or a saved prompt that could be better. Only a
 * suggestion: nothing changes until the user applies it.
 */
export const agentFeedback = sqliteTable(
  'agent_feedback',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    /** The MCP connection that sent it. Not a foreign key: the report outlives a revoked connection. */
    mcpTokenId: text('mcp_token_id').notNull(),
    /** The connection's name when it was sent ("Claude Code"). */
    source: text('source').notNull(),
    kind: text('kind', { enum: ['typo', 'unclear', 'poor_prompt', 'other'] }).notNull(),
    targetType: text('target_type', { enum: ['prompt', 'meeting', 'dictation', 'capture'] }).notNull(),
    /** A saved prompt, recording, dictation or capture id. No foreign key: it can point at any of them. */
    targetId: text('target_id').notNull(),
    /** The prompt's or item's name when it was reported, to show without a join. */
    targetLabel: text('target_label').notNull(),
    /** The prompt's `updated_at` when it was reported, so a report on an older version can say so. */
    targetVersion: integer('target_version'),
    excerpt: text('excerpt'),
    explanation: text('explanation').notNull(),
    suggestedRewrite: text('suggested_rewrite'),
    status: text('status', { enum: ['new', 'applied', 'dismissed'] }).notNull(),
    /** One report per connection, target version and text: a retried call isn't counted twice. */
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (t) => [
    uniqueIndex('agent_feedback_user_dedupe_uq').on(t.userId, t.dedupeKey),
    index('agent_feedback_user_status_idx').on(t.userId, t.status, t.targetType, t.targetId),
  ],
);

export const deviceTokens = sqliteTable(
  'device_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    name: text('name').notNull(),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
  },
  (t) => [
    uniqueIndex('device_tokens_hash_uq').on(t.tokenHash),
    index('device_tokens_user_idx').on(t.userId),
  ],
);

export const devicePairingCodes = sqliteTable(
  'device_pairing_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    deviceId: text('device_id').notNull(),
    name: text('name').notNull(),
    rootFolderPath: text('root_folder_path').notNull(),
    /** What asked for the code. Null on codes from before phones could pair: a Mac. */
    platform: text('platform', { enum: ['macos', 'ios'] }),
    rawToken: text('raw_token'),
    claimedByUserId: text('claimed_by_user_id'),
    /** Why approving in the browser failed, so the device stops waiting and says so. */
    failure: text('failure', { enum: ['device_already_registered'] }),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('device_pairing_codes_expires_idx').on(t.expiresAt)],
);

/**
 * A computer asking to connect its agents (server/computers.ts). It shows the code and waits with the
 * secret; only the person, signed in on the web, can allow it. Neither is kept, only their hashes.
 */
export const computerLinks = sqliteTable(
  'computer_links',
  {
    codeHash: text('code_hash').primaryKey(),
    secretHash: text('secret_hash').notNull(),
    computerId: text('computer_id').notNull(),
    name: text('name').notNull(),
    /** What the person called it when they allowed it. */
    givenName: text('given_name'),
    platform: text('platform', { enum: ['macos', 'linux'] }).notNull(),
    /** The agents found there, as ids. */
    appsJson: text('apps_json').notNull(),
    status: text('status', { enum: ['waiting', 'allowed', 'denied', 'done'] }).notNull().default('waiting'),
    /** Who answered, and what they allowed. */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    scopesJson: text('scopes_json'),
    agentMode: text('agent_mode'),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('computer_links_secret_uq').on(t.secretHash), index('computer_links_expires_idx').on(t.expiresAt)],
);

export const contactMessages = sqliteTable(
  'contact_messages',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    topic: text('topic').notNull().default('general'),
    message: text('message').notNull(),
    handledAt: integer('handled_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('contact_messages_created_idx').on(t.createdAt)],
);

export const embeddings = sqliteTable(
  'embeddings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    sourceType: text('source_type', { enum: ['meeting', 'dictation', 'capture'] }).notNull(),
    sourceId: text('source_id').notNull(),
    chunkIdx: integer('chunk_idx').notNull(),
    contentExcerpt: text('content_excerpt').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('embeddings_user_idx').on(t.userId),
    index('embeddings_source_idx').on(t.sourceType, t.sourceId),
  ],
);

/**
 * One row per searchable item (a recording, a dictation, a capture) with its text gathered into the
 * columns search weighs differently. Kept by SQL triggers (`drizzle/0066_search_index.sql`), never
 * written from code, and mirrored into the FTS5 table `search_fts`. See `docs/SEARCH.md`.
 */
export const searchDocs = sqliteTable(
  'search_docs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    source: text('source', { enum: ['meeting', 'dictation', 'capture'] }).notNull(),
    itemId: text('item_id').notNull(),
    userId: text('user_id').notNull(),
    title: text('title').notNull().default(''),
    /** Speaker names, people the summary mentions, and who was invited. */
    people: text('people').notNull().default(''),
    /** The summary: description, TL;DR, decisions, action items, topics. A capture's app, window and note. */
    summary: text('summary').notNull().default(''),
    /** What the user wrote about it themselves. */
    notes: text('notes').notNull().default(''),
    /** What was said, or the text of the note or picture. */
    body: text('body').notNull().default(''),
  },
  (t) => [uniqueIndex('search_docs_item_uq').on(t.source, t.itemId)],
);

/**
 * Asks for one item's search row to be rebuilt: inserting `(source, item_id)` runs the trigger that
 * rebuilds it and removes the request. The triggers on the source tables insert here, so each kind of
 * row is built in one place. Always empty at rest.
 */
export const searchRefresh = sqliteTable('search_refresh', {
  source: text('source', { enum: ['meeting', 'dictation', 'capture'] }).notNull(),
  itemId: text('item_id').notNull(),
});

export const productMetricsDaily = sqliteTable('product_metrics_daily', {
  date: text('date').primaryKey(),
  signups: integer('signups').notNull().default(0),
  onboardedUsers: integer('onboarded_users').notNull().default(0),
  pairedDevices: integer('paired_devices').notNull().default(0),
  usersFirstRecording: integer('users_first_recording').notNull().default(0),
  usersFirstTranscript: integer('users_first_transcript').notNull().default(0),
  usersFirstBriefUse: integer('users_first_brief_use').notNull().default(0),
  usersFirstReturn7d: integer('users_first_return_7d').notNull().default(0),
  meetingsStarted: integer('meetings_started').notNull().default(0),
  meetingsCompleted: integer('meetings_completed').notNull().default(0),
  meetingsBriefUsed: integer('meetings_brief_used').notNull().default(0),
  meetingsFailed: integer('meetings_failed').notNull().default(0),
  meetingsStuck: integer('meetings_stuck').notNull().default(0),
  processingSamples: integer('processing_samples').notNull().default(0),
  processingMsTotal: integer('processing_ms_total').notNull().default(0),
  processingMsMax: integer('processing_ms_max').notNull().default(0),
  firstTranscriptSamples: integer('first_transcript_samples').notNull().default(0),
  firstTranscriptMsTotal: integer('first_transcript_ms_total').notNull().default(0),
  firstTranscriptMsMax: integer('first_transcript_ms_max').notNull().default(0),
  audioSeconds: integer('audio_seconds').notNull().default(0),
  estimatedAiCostMicrousd: integer('estimated_ai_cost_microusd').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
});

export const rateLimits = sqliteTable(
  'rate_limits',
  {
    key: text('key').primaryKey(),
    count: integer('count').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('rate_limits_expires_idx').on(t.expiresAt)],
);

/** File imports are deduplicated within an owner, never across users. */
export const recordingImports = sqliteTable('recording_imports', {
  meetingId: text('meeting_id').primaryKey().references(() => meetings.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id),
  fingerprint: text('fingerprint').notNull(),
  segmentCount: integer('segment_count').notNull(),
  durationMs: integer('duration_ms').notNull(),
  // 'freeing': a cancelled import whose audio the hourly sweep is deleting; nothing may resume or finalize it until it is 'cancelled' again.
  state: text('state', { enum: ['uploading', 'processing', 'cancelled', 'freeing'] }).notNull().default('uploading'),
  createdAt: integer('created_at').notNull(),
}, (t) => [uniqueIndex('recording_imports_owner_fingerprint_uq').on(t.userId, t.fingerprint)]);

/** Conservative reservations are independent of Cloudflare's delayed invoice totals. */
export const aiCreditBudgets = sqliteTable('ai_credit_budgets', {
  scope: text('scope').primaryKey(), reservedMicrousd: integer('reserved_microusd').notNull().default(0),
});
export const aiCreditUsage = sqliteTable('ai_credit_usage', {
  id: text('id').primaryKey(), accountId: text('account_id').notNull(), model: text('model').notNull(), purpose: text('purpose').notNull(),
  reservedMicrousd: integer('reserved_microusd').notNull(), estimatedMicrousd: integer('estimated_microusd'), inputUnits: integer('input_units'), outputTokens: integer('output_tokens'),
  pricingVersion: text('pricing_version').notNull().default('2026-10-20'), state: text('state').notNull(), createdAt: integer('created_at').notNull(), finishedAt: integer('finished_at'),
}, (t) => [index('ai_credit_usage_created_idx').on(t.createdAt)]);

/** Human-confirmed speech corrections, scoped to the authenticated account. */
export const personalDictionary = sqliteTable('personal_dictionary', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  sourceKey: text('source_key').notNull(),
  from: text('from_text').notNull(),
  to: text('to_text').notNull(),
  /** 'manual' (typed in Settings) or 'learned' (from an edit); NULL rows predate tracking. */
  origin: text('origin').$type<'manual' | 'learned'>(),
  /** Times the same fix was made. A learned word steers transcription from the second, or once the user keeps it. */
  seen: integer('seen').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [uniqueIndex('personal_dictionary_user_source_uq').on(t.userId, t.sourceKey)]);

/**
 * Voice snippets: saying `trigger` in a dictation types `text` instead. A
 * snippet with a `field` is also what the Mac's Fill field shortcut pastes
 * into a form field asking for that (see `@/lib/snippets`).
 */
export const snippets = sqliteTable('snippets', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  /** The trigger, lowercased with its spacing collapsed: one snippet per phrase. */
  triggerKey: text('trigger_key').notNull(),
  trigger: text('trigger').notNull(),
  text: text('text').notNull(),
  field: text('field'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [uniqueIndex('snippets_user_trigger_uq').on(t.userId, t.triggerKey)]);

/**
 * A notetaker bot sent to an online meeting: Eavesy's own (`eavesy`), or a
 * Recall.ai bot from before it (`recall`, kept for old rows; the hourly cron
 * fails any still on its way, since that service is gone). `provider_bot_id`
 * is the bot's own id for Eavesy's bots; it named the Recall bot before.
 * The meeting row is created once the bot starts recording; until then this row
 * is the user's request. Status only moves forward (see `BOT_STATUS_ORDER`);
 * `in_call` is only ever on old Recall rows.
 */
export const meetingBots = sqliteTable('meeting_bots', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  meetingId: text('meeting_id').references(() => meetings.id, { onDelete: 'set null' }),
  /** The calendar meeting this bot was sent to by the account's capture plan; null when sent by hand. */
  calendarEventId: text('calendar_event_id'),
  /** The name it joins under; null joins as BOT_NAME. */
  botName: text('bot_name'),
  provider: text('provider', { enum: ['recall', 'eavesy'] }).notNull(),
  providerBotId: text('provider_bot_id'),
  meetingUrl: text('meeting_url').notNull(),
  platform: text('platform', { enum: ['zoom', 'meet', 'teams'] }).notNull(),
  title: text('title'),
  folderId: text('folder_id'),
  joinAt: integer('join_at'),
  status: text('status', {
    enum: ['scheduling', 'scheduled', 'joining', 'waiting_room', 'in_call', 'recording', 'call_ended', 'collecting', 'done', 'failed', 'cancelled'],
  }).notNull(),
  /** The provider's machine-readable reason for the latest status, when it gave one. */
  statusDetail: text('status_detail'),
  /** The bot's clock at the newest status applied; a report from before it is ignored. */
  statusAt: integer('status_at'),
  collectAttempts: integer('collect_attempts').notNull().default(0),
  /** The daily canary (meeting-bots/canary.ts): it never makes a meeting or keeps audio. */
  canary: integer('canary', { mode: 'boolean' }).notNull().default(false),
  /** Names a canary read off the call, participants and speakers; null until it got in. */
  canaryNames: integer('canary_names'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => [
  index('meeting_bots_user_created_idx').on(t.userId, t.createdAt),
  uniqueIndex('meeting_bots_provider_bot_uq').on(t.provider, t.providerBotId),
  index('meeting_bots_status_updated_idx').on(t.status, t.updatedAt),
  index('meeting_bots_meeting_idx').on(t.meetingId),
  index('meeting_bots_calendar_event_idx').on(t.calendarEventId),
]);

/** Provider webhook deliveries already applied, so a redelivery is a no-op. */
export const providerWebhookEvents = sqliteTable('provider_webhook_events', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  receivedAt: integer('received_at').notNull(),
}, (t) => [index('provider_webhook_events_received_idx').on(t.receivedAt)]);

/**
 * One email sent, or to be sent, through the transactional email provider.
 * `idempotency_key` is unique per meeting and recipient, so a retried job finds
 * the row it already made instead of sending again. `unknown` means a send was
 * attempted without a definite answer; it is never resent automatically, and a
 * later provider webhook can still settle it.
 */
export const emailDeliveries = sqliteTable('email_deliveries', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  meetingId: text('meeting_id').references(() => meetings.id, { onDelete: 'set null' }),
  /** `meeting_recap` goes to the owner; `meeting_notes` is the owner's notes sent on to an attendee. */
  kind: text('kind', { enum: ['meeting_recap', 'meeting_notes'] }).notNull(),
  recipient: text('recipient').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  provider: text('provider', { enum: ['resend'] }).notNull(),
  providerMessageId: text('provider_message_id'),
  status: text('status', {
    enum: ['queued', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'unknown'],
  }).notNull(),
  /** Why the latest status was set: a provider bounce type, an error code, a skip reason. */
  statusDetail: text('status_detail'),
  /** Provider time of the newest event applied; older webhook deliveries are ignored. */
  statusAt: integer('status_at'),
  attempts: integer('attempts').notNull().default(0),
  /** The owner's own note to attendees, sent above the notes. */
  note: text('note'),
  sentAt: integer('sent_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => [
  uniqueIndex('email_deliveries_idempotency_uq').on(t.idempotencyKey),
  uniqueIndex('email_deliveries_provider_message_uq').on(t.provider, t.providerMessageId),
  index('email_deliveries_user_created_idx').on(t.userId, t.createdAt),
  index('email_deliveries_recipient_status_idx').on(t.recipient, t.status),
  index('email_deliveries_status_updated_idx').on(t.status, t.updatedAt),
  index('email_deliveries_meeting_idx').on(t.meetingId),
]);

/**
 * A note write an agent named with a request_id, so a retry after a lost reply
 * gets the first answer back instead of a second note or a second append.
 * Keyed per connection: one connection's ids never collide with another's.
 * `result` is null while the write is under way; `argsHash` refuses reusing an id
 * for a different call. Rows older than a week are pruned as new ones arrive.
 */
export const noteRequests = sqliteTable('note_requests', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  connectionId: text('connection_id').notNull(),
  requestId: text('request_id').notNull(),
  tool: text('tool', { enum: ['save_note', 'update_note'] }).notNull(),
  argsHash: text('args_hash').notNull(),
  captureId: text('capture_id'),
  result: text('result'),
  createdAt: integer('created_at').notNull(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.connectionId, t.requestId] }),
  index('note_requests_user_created_idx').on(t.userId, t.createdAt),
]);

/** A company or team account: people who belong together. One person is in at most one. */
export const teams = sqliteTable('teams', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** Who made it. Not a foreign key: the team outlives that account. */
  createdBy: text('created_by').notNull(),
  /** What the company or team does, for every member's transcripts and notes. */
  about: text('about'),
  /** Names and terms every member's transcripts should spell like this. */
  vocabularyJson: text('vocabulary_json').notNull().default('[]'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const teamMembers = sqliteTable(
  'team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    /** `owner` can do everything, `admin` manages people, `member` belongs. A team always has an owner. */
    role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull(),
    /** The member's own choice: whether the team's owners and admins see recordings they make. */
    sharesRecordings: integer('shares_recordings', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    // One team per person, for now.
    uniqueIndex('team_members_user_uq').on(t.userId),
  ],
);

/**
 * Who works together in a project, and what each may do there (server/project-sharing.ts). Empty for a project
 * that is one person's alone; once others are added, its owner has a row too.
 */
export const projectMembers = sqliteTable(
  'project_members',
  {
    folderId: text('folder_id')
      .notNull()
      .references(() => folders.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The team they were added from. Leaving it ends their access. */
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** `view` reads, `work` also files and logs, `manage` also adds people. */
    role: text('role', { enum: ['view', 'work', 'manage'] }).notNull(),
    /** Here because the project is the whole team's (`folders.team_id`). It ends when the project stops being so. */
    viaTeam: integer('via_team', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.folderId, t.userId] }), index('project_members_user_idx').on(t.userId)],
);

/** An invitation to an email address. Whoever signs in with that address can accept it. */
export const teamInvites = sqliteTable(
  'team_invites',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id),
    /** Lower-cased. */
    email: text('email').notNull(),
    role: text('role', { enum: ['admin', 'member'] }).notNull(),
    /** Who sent it. Not a foreign key: the invitation outlives that account. */
    invitedBy: text('invited_by').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [uniqueIndex('team_invites_team_email_uq').on(t.teamId, t.email), index('team_invites_email_idx').on(t.email)],
);

/** Agent proposals become runnable only through the account owner's review page. */
export const browserJobs = sqliteTable(
  'browser_jobs',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id').references(() => mcpTokens.id, { onDelete: 'cascade' }),
    urls: text('urls').notNull(),
    lease: integer('lease'),
    state: text('state').notNull(),
    results: text('results').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('browser_jobs_user_idx').on(t.userId, t.createdAt), index('browser_jobs_expiry_idx').on(t.expiresAt)],
);

/**
 * Work the user's agents share: one creates a task, any of them claims it, and
 * its log is how they brief, hand off and report to each other
 * (server/agent-tasks.ts, docs/shared-tasks.md).
 */
export const agentTasks = sqliteTable(
  'agent_tasks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    folderId: text('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    /** Read by the project's other people. Set when it is filed, if there are any (server/project-sharing.ts). */
    shared: integer('shared', { mode: 'boolean' }).notNull().default(false),
    /** The task this one is a part of. Its log hears when this one finishes, blocks or changes hands. */
    parentId: text('parent_id'),
    title: text('title').notNull(),
    brief: text('brief').notNull(),
    /** The repository or folder it is about, as agents there name it: what an agent still knows after its context is reset. */
    workspace: text('workspace'),
    status: text('status', { enum: ['open', 'working', 'blocked', 'done', 'cancelled'] }).notNull(),
    /** The agent it is meant for, by name. A hint: any agent may claim it. */
    forAgent: text('for_agent'),
    createdBy: text('created_by').notNull(),
    /** Who has it now. The claim id tells its session from others and is shown to nobody else; it guards against mix-ups, and is no credential. It lapses at `leaseUntil`. */
    holder: text('holder'),
    holderConnectionId: text('holder_connection_id'),
    claimId: text('claim_id'),
    leaseUntil: integer('lease_until'),
    /** The number of the newest log entry, and its id: an entry is written only if the change to the task landed. */
    seq: integer('seq').notNull(),
    lastEntryId: text('last_entry_id').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    /** The same ticket in another system: which one, its key there and its address. One task for each key. */
    linkSystem: text('link_system'),
    linkKey: text('link_key'),
    linkUrl: text('link_url'),
    /** The connection that linked it. That system runs the ticket, so it may finish or cancel it whoever holds it. */
    linkConnectionId: text('link_connection_id'),
    /** A question is closed by its answer. A decision is a record from the start, closed until another replaces it. */
    kind: text('kind', { enum: ['work', 'question', 'decision'] }).notNull().default('work'),
    /** A person's exact words, which settled it: who said them, where and when, and the agent that wrote them down, if one did. */
    saidJson: text('said_json'),
    /** The decision this one takes the place of. Unique, so of two at once only one does. */
    replaces: text('replaces'),
  },
  (t) => [uniqueIndex('agent_tasks_replaces_uq').on(t.replaces), uniqueIndex('agent_tasks_link_uq').on(t.userId, t.linkSystem, t.linkKey), index('agent_tasks_user_status_idx').on(t.userId, t.status, t.updatedAt), index('agent_tasks_parent_idx').on(t.parentId), index('agent_tasks_folder_idx').on(t.folderId)],
);

/** A shared task's log, oldest first by `seq`. Entries are never edited. */
export const agentTaskEntries = sqliteTable(
  'agent_task_entries',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind', {
      enum: ['created', 'claimed', 'note', 'progress', 'blocked', 'handoff', 'released', 'done', 'cancelled', 'reopened', 'subtask', 'answered'],
    }).notNull(),
    /** Whose agent, or who, wrote it, when the task is shared. `user_id` is the task's owner. */
    authorId: text('author_id'),
    /** What the writer called itself, and its connection's name then. A person has no connection. */
    agent: text('agent').notNull(),
    connection: text('connection'),
    connectionId: text('connection_id'),
    text: text('text').notNull(),
    /** Ids of library items it points at. */
    refsJson: text('refs_json').notNull().default('[]'),
    /** What the next agent must know, kept apart from the prose: decisions, constraints, next steps, and earlier ones this entry retires. */
    factsJson: text('facts_json'),
    requestId: text('request_id'),
    argsHash: text('args_hash'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('agent_task_entries_seq_uq').on(t.taskId, t.seq),
    uniqueIndex('agent_task_entries_request_uq').on(t.userId, t.connectionId, t.requestId),
  ],
);

/**
 * An agent that said it is here: what it calls itself, where it is working and on what, and how far it has
 * read its messages (server/agent-room.ts, docs/shared-tasks.md). One row per name on a connection.
 */
export const agentPresence = sqliteTable(
  'agent_presence',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id').notNull(),
    /** The name in lower case, which is what tells two agents on one connection apart. */
    agentKey: text('agent_key').notNull(),
    agent: text('agent').notNull(),
    connection: text('connection').notNull(),
    /** What the user calls the computer it runs on, as the agent gave it. */
    computer: text('computer'),
    doing: text('doing'),
    workspace: text('workspace'),
    folderId: text('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    /** Seen by the project's other people, as with a task. */
    shared: integer('shared', { mode: 'boolean' }).notNull().default(false),
    /** The newest message it was given, or that was passed over because it was not for it. */
    readId: integer('read_id').notNull().default(0),
    seenAt: integer('seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.connectionId, t.agentKey] }), index('agent_presence_seen_idx').on(t.seenAt), index('agent_presence_folder_idx').on(t.folderId).where(sql`folder_id IS NOT NULL`)],
);

/** Messages between the user's agents, and from the user to them. Kept for a week: what should last goes in a note. */
export const agentMail = sqliteTable(
  'agent_mail',
  {
    /** Counts up, so "read as far as" is one number. */
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sender: text('sender').notNull(),
    /** Null for the person, who has no connection. */
    connection: text('connection'),
    connectionId: text('connection_id'),
    /** Who it is for, in the sender's words. Null: whoever works in the same place. */
    recipient: text('recipient'),
    /** Set when those words are exactly one agent's name: then it is for that name only. */
    recipientKey: text('recipient_key'),
    /** Whose agent that is: teammates can have agents of the same name. */
    recipientUserId: text('recipient_user_id'),
    workspace: text('workspace'),
    folderId: text('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    /** Read by the project's other people, as with a task. */
    shared: integer('shared', { mode: 'boolean' }).notNull().default(false),
    text: text('text').notNull(),
    refsJson: text('refs_json').notNull().default('[]'),
    taskId: text('task_id'),
    replyTo: integer('reply_to'),
    /** The connection and its request_id, so a retry is answered and not sent twice. */
    requestKey: text('request_key'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('agent_mail_user_idx').on(t.userId, t.id), index('agent_mail_created_idx').on(t.createdAt), index('agent_mail_folder_idx').on(t.folderId, t.id).where(sql`folder_id IS NOT NULL`), uniqueIndex('agent_mail_request_uq').on(t.userId, t.requestKey)],
);

/**
 * What happened in the vault (server/vault.ts, docs/vault.md): each change to a note, and the lines agents
 * write about their work. Entries are never edited. They go with their note when it is deleted for good.
 */
export const vaultLog = sqliteTable(
  'vault_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The note that changed. Null on a line about work. */
    captureId: text('capture_id').references(() => captures.id, { onDelete: 'cascade' }),
    /** The project of a line about work. A note's entries follow the note, wherever it is filed now. */
    folderId: text('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    /** Read by the project's other people. On a note's entry: it was shared when this happened, so what came before stays its owner's. */
    shared: integer('shared', { mode: 'boolean' }).notNull().default(false),
    /** Whose agent, or who, did it. `user_id` is the note's owner. Null on entries from before notes were shared. */
    authorId: text('author_id'),
    action: text('action', { enum: ['created', 'added', 'rewrote', 'renamed', 'moved', 'attached', 'logged'] }).notNull(),
    /** What the agent called itself, and its connection's name then. A person has neither. */
    agent: text('agent'),
    connection: text('connection'),
    text: text('text'),
    /** The note's text before a rewrite, in R2. Null when nothing was lost, or once the version is let go. */
    r2Key: text('r2_key'),
    requestKey: text('request_key'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('vault_log_user_idx').on(t.userId, t.createdAt),
    index('vault_log_capture_idx').on(t.captureId, t.id),
    uniqueIndex('vault_log_request_uq').on(t.userId, t.requestKey),
  ],
);

/** A file kept with a note. Its bytes come in a second request, and until then `uploadedAt` is null. */
export const noteFiles = sqliteTable(
  'note_files',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    captureId: text('capture_id')
      .notNull()
      .references(() => captures.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull().default(0),
    r2Key: text('r2_key').notNull(),
    /** Signs this file's short-lived links. Never leaves the server. */
    secret: text('secret').notNull(),
    /** Whose agent, or who, added it. `user_id` is the note's owner. */
    authorId: text('author_id'),
    agent: text('agent'),
    connection: text('connection'),
    uploadedAt: integer('uploaded_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('note_files_capture_idx').on(t.captureId), index('note_files_user_idx').on(t.userId), index('note_files_pending_idx').on(t.createdAt).where(sql`uploaded_at IS NULL`)],
);

export const memoryReviews = sqliteTable('memory_reviews', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  enabled: integer('enabled').notNull(),
  cursor: integer('cursor').notNull(),
  afterId: text('after_id').notNull(),
  due: integer('due').notNull(),
  reviewed: integer('reviewed'),
}, t => [index('memory_due').on(t.enabled, t.due)]);

// Separate from searchable captures so private drafts can never leak through library search or sync.
export const memoryCards = sqliteTable('memory_cards', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  fingerprint: text('fingerprint').notNull(),
  topic: text('topic').notNull(),
  section: text('section').notNull(),
  body: text('body').notNull(),
  state: text('state').notNull(),
  source: text('source').notNull(),
  capture: text('capture').references(() => captures.id, { onDelete: 'cascade' }),
  meeting: text('meeting').references(() => meetings.id, { onDelete: 'cascade' }),
  created: integer('created').notNull(),
  updated: integer('updated').notNull(),
}, t => [
  uniqueIndex('memory_unique').on(t.userId,t.fingerprint),
  index('memory_recent').on(t.userId,t.state,t.updated),
]);
