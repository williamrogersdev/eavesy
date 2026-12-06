# Plan: Eavesy on the phone

Status: proposal (2026-12-05). It describes where the iPhone app in `mobile/`
should go next. The first version shipped in #378 and is described in
[`mobile/README.md`](../../mobile/README.md); this plan keeps its design
(offline outbox, idempotent uploads, device-token auth) and fills the gaps.
Where this plan and [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) disagree about
what exists today, the architecture doc wins.

## What the app is for

Eavesy on the phone, not a recorder beside it. It does three things:

**Captures.** You open it, or don't even open it, and keep one of:

- a **recording**: a meeting you are in, or a voice note to yourself
- a **typed note**
- a **picture**
- a **screenshot**

**Understands.** A recording comes back as more than a transcript: who spoke,
what it was about, what was decided, who does what by when, what to follow up
and what is still open. A recording made during a meeting in your calendar is
filed under that meeting, with who was invited, wherever it was recorded: this
phone, a Mac, or the notetaker that joined the call.

**Answers.** Ask Eavesy a question and it reads everything in your account
(meetings, voice notes, notes, pictures, from every device) and answers from
it, saying which recording or note each fact came from. Ask from the library,
or from inside one recording about that recording.

Each capture is saved on the phone at once, goes to your account when there is
a network, and shows up on your Macs and at eavesy.com. What you saved
elsewhere shows up on the phone.

Three rules decide every trade-off below:

1. **A capture is never lost and never waits.** It is on disk before the
   network is touched, and the screen never blocks on an upload.
2. **Tap and start.** One tap from the Home Screen, Lock Screen, Action button
   or share sheet reaches a capture. No tab bar, no menus on the way.
3. **Small and quick.** System frameworks only, nothing downloaded after
   install, and the first screen draws before any file or network work.

## Budgets

These are targets to measure against, not measurements. Step 1 of the build
order adds the measuring.

| What | Target |
|---|---|
| Download size (App Store, thinned) | under 10 MB |
| Cold launch to a tappable capture dock | under 400 ms on an iPhone 12 |
| Tap Record to audio being captured | under 150 ms after launch |
| Save a note or picture (tap to "saved") | under 100 ms, with no network |
| Opening the app with 5,000 items in the library | same launch time as with 50 |
| A picture on the wire | about 1 MB |
| An hour of voice on the wire | about 15 MB |
| Third-party dependencies | none |

## What exists today

| Part | State |
|---|---|
| Sign-in | Browser pairing, device token in the Keychain. Done. |
| Outbox | One folder per capture, atomic writes, oldest first, backoff. Done. |
| Voice | Mono AAC segments of about a minute, uploaded while recording, finalized through `/api/sessions`. Done. |
| Notes and images | `POST /api/devices/captures`, idempotent on the capture's UUID. Done. |
| Library | `GET /api/sessions?all=1` and `GET /api/devices/captures?all=1`, 100 rows each, cached in one JSON file. Works, doesn't scale. |
| Live updates | WebSocket through the `DropsHub` Durable Object, foreground only. Done. |
| Fast ways in | Quick actions, four App Intents, `eavesy://` links, share extension. Every one of them opens the app. |

What is missing or slow, found by reading the code:

- **Launch does file work on the main thread.** `AppModel.init` reads every
  `item.json` in the outbox and decodes `library.json` before the first frame.
  Synced items are never removed from the outbox, so this grows forever.
- **Every refresh refetches everything.** Each live event, pull or launch
  downloads both lists whole. There is no cursor, nothing past the newest 100,
  and deletions made elsewhere never reach the phone.
- **Image rows download the full image.** `LibraryList` calls
  `captureContent(id:)`, which returns the original. There are no thumbnails.
- **Pictures go up as full-size JPEG** (quality 0.85, camera resolution), often
  several MB each.
- **Voice is 64 kbps at 48 kHz.** Speech transcribes the same at half that.
- **Uploads stop when iOS suspends the app.** `finishInBackground` gets about
  30 seconds. A long recording made in a tunnel waits until the app is next
  opened. (Fixed in step 4.)
- **The share extension only drops files in an inbox.** Nothing uploads until
  the app is opened. (Fixed in step 4.)
- **No push.** The phone learns about a finished transcript, or a note made on
  the Mac, only while it is on screen.
- **No search, no ask, no editing, no deleting, no playback.**
- **Search isn't reachable.** `/api/search` and `/api/library/ask` accept the
  browser session only, not a device token.

## The shape

```mermaid
flowchart LR
  subgraph Phone
    A[App] --> S[(Shared container<br/>outbox + library.sqlite)]
    X[Share extension] --> S
    I[App Intents<br/>widgets, Action button] --> S
    S --> U[Background upload session]
    F[Change feed client] --> S
  end
  U -->|idempotent PUT/POST| W[web Worker /api]
  W --> R2[(R2)]
  W --> D1[(D1)]
  W --> Q[processing queue<br/>transcribe, summarize]
  W --> H[DropsHub<br/>Durable Object]
  H -->|WebSocket, foreground| F
  W -->|APNs, background| F
  D1 -->|GET /api/devices/changes| F
  H --> M[Mac apps]
```

One Swift package (`EavesyKit`) holds everything that isn't a screen: the API
client, the outbox, the library database and the sync engine. The app, the
share extension and the intents are thin shells over it. That is how it is
built today; the change is that all three shells get to write and upload,
instead of only the app.

## 1. Local storage

Everything moves into the App Group container (`group.com.eavesy.mobile`) so
the extension and background intents can use it.

**Outbox (unchanged in spirit).** One folder per capture with `item.json` and
its files. It stays the source of truth for anything not yet in the account.
Two changes:

- Once the change feed (below) has returned a capture, the outbox folder is no
  longer the only copy. Its metadata row lives in the library and its files
  become a cache that can be evicted, oldest first, when the cache passes a
  size limit (start at 500 MB). The outbox then only ever holds unfinished
  work, so scanning it at launch stays cheap.
- Two processes can now write it. Each writes only folders it created, writes
  are already atomic, and the app rescans when it comes to the front or
  receives a Darwin notification from the extension.

**Library (new: SQLite).** `library.json` becomes `library.sqlite`, using the
system SQLite through a small wrapper in `EavesyKit`. No package dependency.

- One `items` table for recordings and captures alike: id, client id, kind,
  title, preview text, created, updated, deleted, thumbnail state.
- An FTS5 table over title and text, so search answers offline and instantly.
- A `sync_state` row holding the feed cursor.

The list screen reads a page of 50 rows by index and asks for more as you
scroll. Launch cost no longer depends on how much you have saved.

**Launch order.** Draw the capture dock first, with nothing loaded. Then, off
the main thread: open the database, read the first page, scan the outbox.
Network starts only after that.

## 2. Sending (phone to account)

The outbox and its idempotent steps stay. What changes is who carries the
bytes.

**A background `URLSession`** (`URLSessionConfiguration.background`, with
`sharedContainerIdentifier` set to the App Group) takes over uploads. iOS runs
these transfers outside the app, so they continue when the app is suspended or
killed, and relaunches the app to hear the result. Every upload is already a
file on disk, which is what background sessions need.

- `HTTPTransport` gains a second implementation for it. `SyncEngine` keeps its
  logic and its tests.
- A background transfer can finish while no one is listening. That is safe
  because every step can be repeated: if the engine doesn't know whether an
  upload landed, it sends it again and the server keeps one copy
  (`clientSessionId`, `x-client-capture-id`, segment index).
- Small JSON calls (create session, finalize) stay on the normal session and
  run when the app is woken for the transfers.
- The share extension enqueues its own upload with the same session
  identifier, so "Save to Eavesy" finishes without opening the app. For that
  the device token moves to a Keychain access group both targets can read,
  with accessibility `afterFirstUnlock` so uploads work with the screen locked.

**Smaller payloads.**

| Kind | Today | Proposed |
|---|---|---|
| Picture | JPEG 0.85, camera size | JPEG 0.8, long edge at most 3,072 px. About 1 MB. Not HEIC: nothing on the server converts it, and only Safari can show it. A HEIC picked from Photos is converted too. |
| Screenshot | Whatever was shared | Kept as PNG, untouched. Text has to stay sharp. |
| Voice | AAC 64 kbps, 48 kHz mono | AAC 32 kbps, 24 kHz mono. Half the bytes; Whisper resamples to 16 kHz anyway. Check transcript quality on a few real recordings before switching. |
| Note | Markdown file | Unchanged. |

Images are resized with ImageIO (`CGImageSourceCreateThumbnailAtIndex`), which
never decodes the full bitmap into memory.

## 3. Receiving (account to phone)

**One change feed replaces the two list calls.**

```
GET /api/devices/changes?cursor=<opaque>&limit=200
→ { items: [ { type, id, clientId, kind, title, preview,
               createdAt, updatedAt, deletedAt, hasThumb } ], cursor, more }
```

- It covers recordings and every kind of capture, from every device, oldest
  change first.
- It includes deletions (`deletedAt` set), so something deleted on the Mac
  disappears from the phone. Both tables already have `deleted_at`; the feed
  has to return those rows instead of filtering them out, and a delete has to
  bump `updated_at`.
- The cursor is opaque to the client. On the server it is a position per
  table, using the same `(updated_at, id)` ordering as today's
  `listNoteChanges` and `GET /api/sessions?changedSince`.
- No cursor means "from the beginning", paged. First sign-in shows the newest
  page immediately through the existing list routes and backfills behind it.

The phone applies each page to SQLite in one transaction and saves the cursor
in the same transaction, so a crash mid-sync repeats a page rather than
skipping one.

**Three ways the phone is told to pull the feed:**

| When | How |
|---|---|
| App on screen | The existing `DropsHub` WebSocket. Its `{type:'sync'}` event now triggers a feed pull instead of a full refetch. |
| App in background | A silent APNs push. iOS throttles these, so it is a speed-up, not a guarantee. |
| Fallback | `BGAppRefreshTask`, a few times a day at iOS's discretion, and always on coming to the front. |

**Push (new).** The phone registers its APNs token with
`PUT /api/devices/me/push`. The web Worker signs an ES256 provider token with
WebCrypto and posts to APNs. One visible notification is worth having: "Your
voice note is ready", sent when the summary lands, opening straight to it.
Everything else is silent. Before building, confirm with a short spike that a
Worker can reach `api.push.apple.com` (APNs requires HTTP/2).

**Thumbnails (new).** The device that makes an image capture also makes a
small JPEG of it (800 px on the long edge, under 256 KB) and gives it to the
account with `PUT /api/devices/captures/{id}/thumb`. Other devices read it
with `GET /api/devices/captures/{id}?thumb=1`. The server does no image work:
there is no resizing binding in `web/`, and the phone already has the pixels.
A capture with no thumbnail (an older one, or one from a device that doesn't
send them yet) answers 404, and the phone makes one from the original, once,
and keeps it. List rows use the thumbnail; the original loads only in the
detail view. For a capture made on this phone, nothing is downloaded at all.

**Edits and conflicts.** Pictures, screenshots and recordings never change
after capture, so they cannot conflict. Notes can be edited on any device
(`PUT /api/devices/captures`). Today the last write wins. The phone should send
the `updatedAt` it started from; if the server's copy is newer, the server
answers 409 and the phone saves the edit as a second note rather than
overwrite either. Deletes go through a new device-token
`DELETE /api/devices/captures/{id}` and the existing
`DELETE /api/sessions/{id}`.

## 4. Capture surfaces

The app's one screen stays: library above, capture dock within thumb reach,
Record as the large primary button. What gets added is ways to capture without
arriving at that screen.

| Surface | What it does | Opens the app? |
|---|---|---|
| App, capture dock | All four | It is the app |
| Share sheet | Image, text or link into the outbox, uploads by itself | No |
| "Save to Eavesy" intent with a file or text parameter | Lets a Shortcut hand over content | No |
| Record intent, Action button, Control Center control | Starts a recording | Yes (the microphone needs the app in front to start) |
| Lock Screen and Home Screen widgets | One button each for record, note, picture | Yes |
| Live Activity while recording | Elapsed time and a Stop button on the Lock Screen and Dynamic Island | No |

**Screenshots.** iOS does not let an app capture another app's screen, and
there is no "screenshot taken" trigger for an app to hook. The quickest honest
paths are:

1. **One-press shortcut.** A Shortcut made of "Take Screenshot" then "Save to
   Eavesy" (the new intent that accepts an image), put on the Action button or
   Back Tap. One press, no app opens. The app offers to install this shortcut
   during setup.
2. **Share from the screenshot preview.** Works today; with section 2 it
   uploads by itself.
3. **Pick recent screenshots** inside the app. Works today.

**Recording robustness.** Today an interruption (a phone call) ends the
recording. It should pause, keep the session, and resume when the interruption
ends, since segments already make a gap harmless. File protection for the
outbox is `completeUntilFirstUserAuthentication` so segments can be written
with the screen locked.

## 5. AI

Run it on the server, and keep the phone thin. The models, keys, credit
budgets and provider choice already live in `web/` and are shared with the Mac
and the site. Nothing is downloaded to the phone, which protects the size
budget.

| Feature | How | Server work |
|---|---|---|
| Transcript, title, summary of a voice note | Existing pipeline (`/api/sessions`, processing queue). Already works. | None |
| Search | Local FTS5 answers as you type; server semantic search (`/api/search`) merges in when online | Accept device tokens on `/api/search` |
| Ask Eavesy | `POST /api/assistant/turn` with `features: ["phone"]`. The server runs the library tools itself (search, list, read a recording, action items, projects) and returns the answer; the phone sends only the conversation and its clock. An Ask button in the title bar, and typing a question into search offers to ask it. | A `phone` feature: the library tools only, and a prompt about the phone rather than the Mac |
| Ask about one recording | `/api/meetings/{id}/chat`, from the recording's page. Answered from its transcript and summary. | None |
| Meeting summary | `/api/sessions/{id}/result` already returns the overview, decisions, action items (owner, due), follow-ups and open questions. The phone shows all of them, the user's own notes, and who spoke. | None |
| The meeting you are in | `GET /api/calendar-events` gives the meeting under way and the next one. The library offers it with one Record button from 30 minutes before; the recording is sent with `kind: "meeting"`, so the server links it to the event and briefs the summary with the title and attendees. | None |
| Text in pictures and screenshots | Vision text recognition on the phone at save time (a system framework, no download). The text feeds local search at once and is sent to the account so the Mac and site can search it too. | A small route to store it in `captures.transcript`, which exists and is unused for images |
| Live captions while recording | On-device speech recognition. Later, and only if it holds the launch and battery budgets. | None |

Not planned: bundling or downloading a language model.

## 6. Security

- The device token stays in the Keychain, now in an access group shared with
  the extension. It is never written to the App Group's files or defaults.
- The app opens only the server it paired with (already enforced in
  `beginSignIn`).
- `eavesy://` links still never start the microphone.
- Push payloads carry no content, only "something changed" or an item id. The
  text of the visible notification is the item's title; make that a setting if
  titles on the Lock Screen turn out to be unwelcome.
- Sign-out revokes the token on the server, clears the library database and
  thumbnails, and keeps unsent captures, as today.

## 7. Server changes, in one list

All in `web/`, all additive, all behind the existing device-token auth
(`resolveIngestActor`).

| Change | Size |
|---|---|
| `GET /api/devices/changes` (unified feed with deletions) | Medium |
| Deletes bump `updated_at`; device-token `DELETE /api/devices/captures/{id}` | Small |
| Thumbnails: `PUT /api/devices/captures/{id}/thumb` and `?thumb=1` on the `GET` | Small |
| `x-if-updated-at` on note `PUT`, answering 409 | Small |
| Device-token `DELETE /api/devices/sessions/{id}` for finished recordings; `meeting` on feed items (built) | Small |
| Device-token audio stream `GET /api/devices/sessions/{id}/audio`, whole file or per minute (built) | Small |
| Device tokens on `/api/search` | Small |
| Store recognized text for an image capture | Small |
| `captures.source` gains `ios`; pictures stop being stored as `capture_mode: screenshot` | Small, one migration |
| `PUT /api/devices/me/push`, a `device_push_tokens` table, an APNs sender, and calls from the points that already call `publishSync` and from summary completion | Medium |

Migrations only add columns, tables and enum values.

## Build order

Each step is its own PR and leaves the app shippable.

1. **Make what exists fast.** Launch work off the main thread, signposts for
   launch and save times, a CI step that reports the app size. Pictures sized
   before upload. Voice bitrate after a quality check.
2. **Feed and database.** `GET /api/devices/changes`, `library.sqlite`, paged
   list, deletions, thumbnails. Outbox pruning. This removes the 100-item
   ceiling.
3. **Ask and meetings.** Ask Eavesy over the whole account and about one
   recording, the full meeting summary, the calendar's current meeting with
   one-tap Record. Moved up: this is what makes the phone Eavesy rather than a
   recorder.
4. **Uploads that finish by themselves.** App Group storage, shared Keychain,
   background `URLSession`, share extension uploading alone, the
   content-carrying intent and the one-press screenshot shortcut. (Built: the
   outbox and token move on first launch, `BackgroundTransport` with results
   recorded by `SyncEngine.record`, the extension's own background session,
   `SaveToEavesyIntent`. The library database and media cache stay in the
   app's container: only the app reads them.)
5. **Edit, delete, play.** Built: note editing with the conflict rule (both
   texts kept), deleting with a 5-second undo from the detail page or a row
   swipe (`DELETE /api/devices/sessions/{id}` for finished recordings), audio
   streamed in the detail view with scrub and 1×/1.5×/2×, and the feed's
   `meeting` flag.
6. **Deeper understanding.** On-device text recognition for pictures (built:
   `TextReader`, sent with `PUT /api/devices/captures/{id}/text`), server
   semantic search merged into local search, answers that link to the items
   they cite, action items across meetings as their own view (built: `TodoView`,
   read-only), asking by voice.
7. **Push and presence.** APNs spike, then registration, silent sync pushes,
   the "ready" notification, background refresh, the recording Live Activity
   and widgets.
8. **Release.** The Release iPhone app workflow tests the app on a simulator, uploads it and submits it to App Review (`docs/RELEASING.md`).

Steps 1, 2 and 4 are what "tap and start, never lose it, quick" depends on.
Step 3 is what makes it worth opening. Steps 5 to 7 can be reordered freely.

## Open questions

- **Android.** The server side of this plan is client-neutral. Nothing here
  should be built in a way that assumes Swift on the other end.
- **Drops.** The Drop inbox (send a file or text to a specific device) isn't
  on the phone. It fits the same feed and outbox, and is left out until
  someone wants it.
- **Where pictures belong.** A picture taken during a recording could attach
  to that recording (`meeting_attachments`) rather than stand alone. Worth
  doing once the Live Activity exists, since that is when you'd take one.
