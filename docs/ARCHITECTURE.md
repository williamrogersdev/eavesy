# Architecture

This document describes how Eavesy is built and deployed.

## Services

```text
macOS capture ──device token──► web session API ──► R2 audio
       │                              │
       │                              └──► Cloudflare Queue
       │                                      │
       │                               processing Worker
       │                              Whisper + summaries
       │                                      │
       └──poll result◄──────────── D1 ◄────────┘
              │                    │
              └──local files       ├──► web dashboard/search
                                   └──► hosted MCP + Vectorize
```

- `web/` is a TanStack Start application deployed as the `eavesy` Worker. It
  owns Clerk browser auth, device pairing, session ingestion, the dashboard,
  short browser recording, and authenticated search.
- `workers/processing/` consumes segment and finalization jobs. It transcribes
  with Workers AI Whisper, updates rolling notes, creates the final Anthropic
  summary, embeds the meeting, and performs scheduled cleanup.
- `workers/mcp/` is a stateless Streamable HTTP MCP server. Read-only tokens are
  created and revoked in Settings; every lookup is scoped to the token's user.
  Agents share work through it ([shared tasks](shared-tasks.md)).
- `mobile/` is a native SwiftUI iPhone app: record, note, picture, screenshot.
  It pairs like the Mac (as `platform: "ios"`), keeps an on-disk outbox, and
  syncs through the same device-token routes (`mobile/README.md`).
- `desktop/` is a Tauri 2 macOS app with an offline launcher UI, Rust state and
  sync, SQLite durability, macOS Keychain device credentials, and a Swift
  ScreenCaptureKit/AVAudioEngine capture sidecar.

## Long-form recording lifecycle

1. The launcher asks for optional meeting context and starts the Swift sidecar.
2. Swift captures microphone and system audio into one continuous archive and
   rolling AAC/M4A segments. It targets one minute (the `segment_sec` desktop
   setting, 30 seconds at least), closing at the first quiet moment after
   that and no later than half as long again.
3. Every sealed segment has an atomic JSON manifest. Rust records it in SQLite
   before scheduling an upload, so app termination or network loss is
   recoverable.
4. Rust idempotently creates the cloud session using a client session ID,
   uploads each segment (multipart at exact 8 MiB boundaries when necessary),
   and records its capture offset so sleep/wake gaps are retained.
5. The web Worker stores bytes in R2, writes session/segment state in D1, and
   enqueues processing.
6. The processing Worker transcribes each segment. Each time the transcribed
   audio crosses another four minutes it refreshes rolling notes without
   diarization and includes the supplied context blurb. Rolling notes are
   streamed from Claude Haiku 5.5 at low effort; the final summary uses the
   summary model. Both bill the user's own Anthropic key when they have one.
7. Stop seals the final segment, waits for durable uploads, and finalizes the
   cloud session. Final processing waits for the last segments (checking every
   10 seconds at first), then creates the title, summary, and embedding.
8. Rust polls the session result, then atomically writes `transcript.md` and
   `summary.md`. The full `audio.m4a` archive already resides in the same local
   recording folder.

While a meeting is live, the web meeting view streams transcript changes from
`GET /api/meetings/:id/transcript` (server-sent events, resumed by cursor) and
falls back to polling when the stream can't open. Each change is a set of
time ranges plus every line now in them, so lines removed as echo disappear
too. The cursor is the latest `meeting_segments.transcribed_at` the client
has seen.

The archive remains in R2 as the durable cloud audio copy. D1 state replaces
the old per-meeting Durable Object design.

## Live captions

With the **Live captions** setting on (the default), the sidecar also runs the
on-device recognizer (same engines as dictation, below) on the mic and system
tracks while a meeting or voice note records (`--captions all`):

- **Permission:** Speech Recognition is asked for at first launch (with the
  mic) and when captions are turned on, never by a recording. Without it,
  recordings behave as before, minus the captions.
- **Display:** Rust forwards every caption as the `recording:caption` Tauri
  event. The HUD shows the newest words of each track on its own labelled line
  ("You", "Others"), and the launcher shows the last few lines.
- **Storage:** caption finals are stored in the local `live_lines` table as
  provisional lines. A writer thread does this behind a bounded queue that
  drops on overflow, so the sidecar's stdout reader never waits on the
  database.
- **Replacement:** every 5 s, Rust asks `/api/sessions/:id/transcript?since=`
  for the cloud's transcript changes: time ranges, with every cloud line in
  them. Locally it removes cloud lines that overlap a range and provisional
  lines whose midpoint falls inside one, then stores the cloud's lines. A
  caption therefore stays until the cloud has covered that moment, and the
  cloud transcript is still the record.
- **Expiry:** provisional lines more than 5 minutes (of recording time) behind
  the newest cloud range were never replaced, so they are dropped.
- **Cleanup:** the table is cleared when the recording completes or fails. A
  deleted meeting (`meeting_not_found`) stops the polling for that recording.

## Caption language

Live captions and dictation caption in the account's transcription language,
which Rust caches from `/api/devices/me` and passes as `--language`:

- **A fixed language** captions in that language, in the user's own regional
  variant when the system speaks it, else the variant for their region, else
  the language's most common one. If no recognizer on the Mac speaks it,
  captions stay in the system language.
- **`auto`** starts in the system language and follows what is spoken. Rust
  sends the sidecar `{"language":"es"}` on stdin when the language most of the
  newest cloud lines were heard in (each line's `language` in the transcript
  delta) changes.
  The sidecar also runs `NLLanguageRecognizer` over recent caption finals and
  switches only on strong evidence, since a recognizer in the wrong language
  mostly writes its own. Every track moves together; the old engine settles
  its last finals while the new one takes the audio from then on. A language
  no recognizer speaks, or whose engine fails to start, is not tried again.

## Dictation

Dictation (the dictation hotkey, the launcher's Dictate button and the "Start
dictation" command) records and uploads like any voice note, so it appears in
web history and search, and crash recovery covers it. It also runs on-device
Apple Speech on the mic with `--captions mic`, in the caption language below.

- **Engines:** SpeechAnalyzer on macOS 26 when the language model is installed
  (otherwise it starts the download and uses the fallback), and
  SFSpeechRecognizer with `requiresOnDeviceRecognition` on older systems.
  Neither runs without Speech Recognition permission.
- **Events:** `caption`, `captions_status` and, at stop, `captions_done` go out
  on stdout beside the usual events. A recognizer failure only turns captions
  off and never stops capture. Audio held while the recognizer starts is capped
  at about 10 s, and anything dropped is counted.
- **Paste on stop:** the sidecar waits up to 3 s for the last finals, then Rust
  pastes the on-device text (the last partial if no final arrived) into the app
  that had focus. If captions were unavailable, failed, dropped audio or timed
  out, or heard nothing, Rust sends the clip to cloud Whisper
  (`/api/transcribe`) and pastes that instead.
- **The record:** the cloud transcript of the upload is the dictation's record
  either way. If both pastes fail, it is pasted once ready.

## Live transcription latency

For each recording, the Mac measures two latencies from the moment the capture
engine reports `ready`:

- **Time to first live caption:** the first on-device caption, partial or
  final. The target is about 2 s or less after the first words.
- **Time to first cloud line:** the first transcript line back from
  `/api/sessions/:id/transcript`. This is bounded by the segment length (60 s),
  plus upload, Whisper and the 5 s poll.

Both are stored in the local `live_metrics` table, kept for 30 days. Each one
is written to the app log the first time it happens (`first live caption after
N ms`, `first cloud line after N ms`). One summary line, `live transcription
latency`, is logged when the recording completes. The app log is part of
**Copy diagnostics**, so a user's report carries the numbers. Audio and text
are never logged. A recording without captions (no permission, an unsupported
language, older macOS) has no first-caption value, and that is the signal that
it fell back.

How it fits together:

1. Audio flows. The on-device recognizer shows words in the HUD within about
   a second.
2. Caption finals are saved as provisional lines.
3. Each 60 s segment uploads, and the processing Worker transcribes it with
   Whisper.
4. The Mac's next poll replaces that time range with cloud lines.
5. On stop, the cloud transcript becomes `transcript.md`, the record.

Dictation stops after step 1 and pastes the on-device text, using Whisper only
when there is none.

## Notetaker bots

For calls the Mac can't record, **Notetaker** (`/app/notetaker`) sends
Eavesy's own bot into a Google Meet or Teams call. Zoom is not supported yet;
it will join through Zoom's Linux Meeting SDK behind the same platform trait.
The bot lives in `workers/meeting-bot`:

- `bot/` is a Rust binary (tokio) that starts Chromium under Xvfb and drives
  it over the DevTools protocol. An injected script taps every remote WebRTC
  audio track into a 16 kHz AudioWorklet and hands PCM blocks to Rust, which
  cuts ~1-minute WAV segments at the first quiet moment after 60 s (90 s at
  most, the Mac app's rule) and uploads them in order. Video is hidden and
  never decoded. Meet and Teams are adapters (`platform/js/*.js`) behind the
  `Session` trait; the leave rules (`rules.rs`) are pure and unit-tested:
  call ended, removed, not admitted, 15 minutes in the lobby, 15 minutes with
  nobody else, 60 seconds alone after others left, 4 hours.
- `src/index.ts` is a Worker with one Durable Object (a Cloudflare Container,
  `standard-1`) per bot, named after the `meeting_bots` id.

The flow:

1. `POST /api/meeting-bots` writes a `meeting_bots` row (`provider =
   'eavesy'`) and calls `BotControl.schedule` over the `MEETING_BOTS` service
   binding. The Durable Object sets an alarm for the start time.
2. At the alarm, `claimBotStart` sets the row's `status_detail` to
   `launching` (only once, and not if it was cancelled) and the container
   starts with the meeting link. A container that can't start fails the bot
   as `start_failed` at once.
3. The bot reports to `http://eavesy.internal/bots/<id>/…`. Those requests
   never leave Cloudflare: the Container's outbound handler takes them and
   only accepts the bot id its own container runs. Status events move the
   bot forward only (`BOT_STATUS_ORDER`); `in_call_recording` creates the
   meeting (`source = 'bot'`). Each segment becomes a `meeting_segments` row
   and a `transcribe-segment` job, so the transcript and rolling notes are
   live, as for the Mac. A heartbeat each minute, in every phase from
   launch on, proves the bot is alive; once in the call it also carries the
   speaking spans from the first one still open or not yet sent, with that
   span's start as `speakersFrom` (`speakersFromUnit: 'ms'`): the server
   replaces every stored span from that time on with them (a time, not an
   index, so a lost report leaves a gap but never doubles or shifts later
   spans). Older bot images send `speakersFrom` as an index, or the whole
   timeline with none; the server still takes both.
4. After the call the bot uploads its last segment and sends `done`, which
   queues `collect-bot-recording`. That job waits for the last segments'
   transcription, names each line's speaker from the speaking timeline
   (`speaker_N` plus `speaker_names_json`), and queues `summarize`.
5. Instead of webhooks and a reconcile cron, the Durable Object checks on its
   bot every two minutes and when its container stops (`watchBot`): a
   container that never reported fails after 5 minutes, and a bot silent for
   10 minutes (20 while it waits in the lobby) or whose container died keeps
   whatever audio arrived. A bot stuck in `collecting` is re-queued by the
   watchdog after 5 minutes and by the hourly sweep after 10.
   "Make it leave" and account deletion reach the container through the
   same binding. Old `recall` rows are failed as `provider_retired`.

## Email recaps

Opt-in per account (**Settings → Email recaps**, `users.email_recaps`): when a
meeting finishes with a summary, the owner gets an email with its TL;DR,
decisions, action items and a link to the transcript, plus the transcript as
`transcript.txt` if `email_recap_transcript` is on (up to 5 MiB). The provider
is [Resend](https://resend.com/docs); it is off unless `RESEND_API_KEY`,
`RESEND_WEBHOOK_SECRET` and `EMAIL_FROM` are set. Recipients are the account's
own address only; sending to other participants is not built.

1. Where `summarize` marks a meeting `complete` with a summary, or the
   whole-file `process-recording` path completes one with a non-empty
   transcript, `queueRecap` queues `send-recap`. Nothing is sent inline. Quick
   notes and empty recordings get no recap.
2. The `send-recap` job inserts an `email_deliveries` row keyed by
   `idempotency_key = meeting_recap:<meetingId>:<recipient>` (unique), so a
   retried or duplicated job finds the same row. Only a `queued` row is sent.
   It claims the row by moving it to `unknown` before calling Resend, with the
   row id as Resend's `Idempotency-Key` and as an `eavesy_delivery` tag.
3. Outcomes: accepted → `sent`; a 429 → back to `queued` and the queue retries;
   another 4xx → `failed`; a timeout, dropped connection, 5xx or 409 stays
   `unknown`. `unknown` means the email may have gone out and is **never
   resent automatically**; a later webhook can still settle it.
4. `POST /api/webhooks/resend` verifies the Svix signature
   (`server/svix.ts`, 5-minute replay window), skips deliveries already in
   `provider_webhook_events` (written only after the update is applied), finds
   the row by Resend's email id or the tag, and moves it forward only
   (`DELIVERY_STATUS_ORDER`): `sent` → `delivered` → `bounced`/`failed` →
   `complained`.
5. Bounces and complaints: an address that bounced permanently, was suppressed
   by Resend or complained gets no more recaps (the row is `failed`,
   `suppressed_recipient`). A complaint also turns the account's recaps off.
6. The hourly cron (`reconcileRecaps`) re-queues `queued` rows untouched for
   30 minutes, fails ones older than 24 hours (`expired`) and leaves `unknown`
   alone. Account deletion removes the account's rows.

## Authentication

Browser requests use Clerk. The Mac and iPhone apps use a random device
token obtained through browser-assisted pairing:

1. The desktop requests a short one-time code.
2. It opens the signed-in confirmation page and polls the pairing status.
3. After confirmation, the server returns the device token once.
4. The desktop stores it in macOS Keychain; D1 stores only its hash.

Anyone can start a code for any device ID, so the confirmation page warns when
the request came from a different network than the approving browser. A Mac
already signed in to another account moves only once that account's credential
is revoked or idle for 14 days. Signing out in the app revokes it on the server
(`DELETE /api/devices/me`).

Session routes derive the user from that token and do not accept a caller-
supplied user ID. Legacy one-shot desktop transcription still has a separate
shared-token compatibility route; it is not used for long-form recording.

Device-token routes for the Mac and iPhone libraries (`/api/devices/*`):

- `GET /api/devices/changes?cursor=&limit=` is one feed of finished recordings
  and device-shared captures (images, notes) from every device, deletions
  included (`deletedAt`), oldest change first. The cursor is opaque: one
  `(updated_at, id)` position per table. `meeting` is true for a recording a
  device started as a meeting (`meetings.kind`), one linked to a calendar
  event, or one the meeting bot took.
- Notes, their files, earlier versions and the log agents keep are the
  [vault](vault.md).
- `GET/POST/PUT /api/devices/captures` list, upload and edit captures. A note
  `PUT` with `x-if-updated-at` answers 409 when the note changed since.
- `GET` or `DELETE /api/devices/captures/:id`; `?thumb=1` returns the small
  JPEG the uploading device sent with `PUT /api/devices/captures/:id/thumb`
  (no server-side resizing). `PUT .../text` stores text a phone recognized in
  a picture as its transcript.
- `DELETE /api/devices/sessions/:id` soft-deletes a finished (`complete` or
  `failed`) recording of the account, from any of its devices; the tombstone
  reaches the other devices through the feed. A repeat answers 200; a
  recording still being made answers 409 (`DELETE /api/sessions/:id` cancels
  those). `GET /api/devices/sessions/:id/audio` streams its audio with `Range`
  support. A recording finished from its minutes (every phone recording) has
  no single file: `?parts=1` lists the minutes and `?part=N` streams one.
- `GET /api/search` also accepts device tokens (a paired device can already read the whole library through `/api/assistant/library`); the website's session works as before.

## AI models

One path per purpose. Workers AI calls go through each Worker's own `AI`
binding, on the account the Worker is deployed to; the model ids and purposes
live in `web/src/lib/ai/workers-ai.ts`. Claude calls go through
`web/src/lib/ai/client.ts` with the server's `ANTHROPIC_API_KEY`, or the
user's own key when they saved one. There is no second account, budget ledger
or feature switch: a purpose is limited only by the quotas in
`web/src/server/rate-limit-store.ts` ([fair-use limits](../web/src/content/docs/fair-use-limits.mdx)).

| Purpose | Model | Path | Guarded by |
|---|---|---|---|
| Speech to text: recordings from the Mac, browser and phone, uploads at `/app/import`, dictations | `@cf/openai/whisper-large-v3-turbo` | `AI` binding | `segment`, `transcribe`, `process` daily quotas; per-IP and server-wide `transcribe`/`process` budgets |
| Speaker labels on one-track recordings that have a single audio file (imports, browser recordings) | `@cf/deepgram/nova-3` with `diarize` | `AI` binding | no quota of its own: one call per recording, from the final summary job or, for a browser recording, from its transcription job, each already behind the quotas above; a failure leaves the transcript unlabelled |
| Transcript repair (spelling from the personal dictionary) | `@cf/google/gemma-4-26b-a4b-it`, thinking off | `AI` binding | runs inside transcription; a failure keeps the words as spoken |
| Rolling notes, final summary, cleaned transcript for agents | Claude (rolling: Haiku; final: the user's summary model) | Anthropic | one per recording; `regenerate` quota for re-runs |
| Search and library vectors | `@cf/qwen/qwen3-embedding-0.6b` (1024 dimensions) | `AI` binding | `search` quota for queries; `library-reindex` for backfills |
| Answers across recordings: `/app/memory`, `POST /api/library/ask`, MCP `ask_library` | draft `@cf/qwen/qwen3.8-27b` (thinking off), audit `@cf/deepseek-ai/deepseek-v4.1-flash-1214` (reasoning off), or `@cf/google/gemma-4-26b-a4b-it` when that call fails | `AI` binding | `chat` quota, given back when no answer is written |
| Translation | `@cf/qwen/qwen3.8-27b`, thinking off | `AI` binding | `translate` quota; per-IP and server-wide `translation` budget |
| Assistant chat, briefs, dictation polish, reply and prompt suggestions, screenshots | Claude, or the provider the user picked | Anthropic / the user's provider | `chat`, `regenerate` and the spend budgets |

The text model's reasoning is switched off for both answer drafts and translation. Measured on
the production account on 2026-12-06: a twelve-excerpt draft took over 55 s with it on and 17 s
with it off; a translation about 1 s with it off.

The audit and repair models replaced Llama 3.3 70B on 2026-12-31, after trying the current
Workers AI models on made-up excerpts and transcripts. Auditing 48 excerpts took DeepSeek V4.1
Flash under 2 s (Llama 5 to 6 s) for slightly less money, and it kept conditions and "said they
would" that Llama dropped. Repairing 8,800 characters took Gemma 4 between 1 and 2 s (Llama about
2 s) at a third of the price, and it fixed errors Llama missed. DeepSeek needs the Workers Paid
plan and allows 20 calls a minute per account, so repair, which runs on every piece of a
recording, doesn't use it, and a refused audit goes to Gemma. EmbeddingGemma 2 found no more than
the current embedding model, so the index stayed as it is. Cloudflare has no newer speech model
at Whisper's price: Nova-3 costs ten times as much per minute.

An upload at `/app/import` is processed like any other recording: the browser
cuts it into four-minute mono WAV segments, each is transcribed by the same
queue job as a recorded segment, and the same summary, embedding and
cleaned-transcript jobs follow. Two things differ, both on purpose: an import
has no calendar context or rolling notes (it is already over), and its
transcript and summary writes recheck that the import was not cancelled
(`web/src/server/processing/import-guard.ts`).

The tables `ai_credit_budgets` and `ai_credit_usage` are the record of a
Workers AI credits trial that ran in autumn 2026. Nothing reads or writes them.

Why these models, what was measured and what the next step up is:
[TRANSCRIPTION-MODELS.md](TRANSCRIPTION-MODELS.md).

## Search and MCP

Completed meetings are embedded with Workers AI using 1024 dimensions and
stored in `eavesy-embeddings`. Searches combine D1 text matches with Vectorize
semantic matches, with `userId` metadata filtering. The MCP server exposes the
same user-scoped meeting/search data through protocol initialization, ping,
`tools/list`, and `tools/call`. Clients send the token in the URL path or as
`Authorization: Bearer`; the Worker's invocation logs are off so URLs carrying
tokens are not retained.

## Failure behavior

- Local audio and manifests are written before the network is trusted.
- Segment/session identifiers make retries idempotent.
- SQLite uses bounded exponential retry timing for pending uploads.
- Multipart state is persisted in D1 and abandoned uploads are cleaned later.
- Finalization requeues while segment transcription is still pending.
- Sleep/wake seals and restarts capture rather than pretending the gap contains
  audio.
- Results are written through temporary files and atomic renames.

## Observability

Every surface (web, processing and MCP Workers, browser, Mac app) can report
errors and content-free product events to PostHog. Reports keep the error message, stack, route, method and
release; a shared scrubber removes bodies, headers, cookies, query strings,
emails, IPs, API keys and tokens, and the Mac app replaces recording and
home-directory paths (folder names are meeting titles). Audio, transcripts, notes and summaries are never sent. The Mac app
also keeps a rotating local log and offers a scrubbed **Copy Diagnostics**
bundle. See [OBSERVABILITY.md](OBSERVABILITY.md) for the exact rules.

## Deliberate launch boundaries

- Long-form recording is macOS-only; the web live-streaming path was removed.
- The browser recorder remains a short, one-shot experience.
- No speaker diarization is promised.
- Local Whisper is not part of this launch; cloud transcription is Workers AI.
- The iPhone app (`mobile/`) records the microphone only, has no live captions, and
  takes screenshots through the photo picker or the share sheet. There is no Android app.
