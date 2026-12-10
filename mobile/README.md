# Eavesy for iPhone

Open it and capture: a meeting or a voice note, a typed note, a picture or a
screenshot. Everything is written to the phone first and then synced to your
account, so it shows up on your Mac and at eavesy.com, and what you saved
there shows up here. Recordings come back with a summary (decisions, who does
what, follow-ups, open questions), and you can ask Eavesy about any of it.

| Path | What it is |
|---|---|
| `EavesyKit/` | Swift package: API client, offline outbox, library database, sync. No UIKit, so `swift test` runs on a Mac. |
| `Eavesy/` | The SwiftUI app: library, capture dock, recorder, shortcuts. |
| `EavesyShare/` | Share extension ("Save to Eavesy" in the share sheet). |
| `EavesyUITests/` | The smoke test: the app on a simulator against a stand-in account. |
| `store/` | The App Store listing: texts, age rating, notes for App Review. |
| `Config/` | Info.plists and entitlements. |
| `Eavesy.xcodeproj` | The project. Both source folders are synchronized, so new files need no project edit. |

## How it works

- **Sign-in** is the Mac app's browser pairing (`docs/ARCHITECTURE.md` →
  Authentication) with `platform: "ios"`. The device token lives in the
  Keychain, in the access group named after the App Group
  (`group.com.eavesy.mobile`), so the share extension can sign uploads too;
  it is readable after first unlock, so uploads work with the screen locked.
  It is never written to the App Group's files or defaults. Signed out,
  captures stay on the phone and go up after sign-in.
- **Outbox.** Each capture is a folder under `Outbox/` in the App Group
  container with an `item.json` and its files, written atomically before any
  upload. The app and the share extension both write it: each change to an
  item is made to the copy on disk under a per-item file lock, so neither
  process overwrites the other's fields, and the extension posts a Darwin
  notification that makes a running app read the outbox again.
  `SyncEngine` sends them oldest first; every step is idempotent (the item's
  UUID is the server's `clientSessionId` / `x-client-capture-id`). Network
  errors back off from 2 s to 5 minutes; a 4xx other than 408/425/429 marks
  the item failed and keeps it on the phone.
- **Uploads that finish by themselves.** Files (notes, pictures, recording
  segments) go up through a background `URLSession`
  (`BackgroundTransport`, session `com.eavesy.mobile.uploads`): iOS carries
  them after the app is suspended or closed and relaunches the app in the
  background to hear the result. A result that arrives with nobody waiting
  is written into the outbox (`SyncEngine.record`: the capture's server id, a
  segment marked sent), and the engine takes the next steps (thumbnail,
  words, finalize) while the app is awake. At launch the session's running
  uploads are adopted first, so a retry waits for the transfer already under
  way instead of sending the bytes again. Small JSON calls stay on the
  ordinary session. Everything stays idempotent, so an upload whose result
  was lost is just sent again and the server keeps one copy.
- **Moving from earlier builds.** On first launch the outbox moves from the
  app's Application Support into the App Group (`OutboxMigration`: copy into
  a staging folder, rename into place, then remove the old copy; a failure
  leaves the old copy and is retried next launch), and the token moves from
  the app's own Keychain group to the shared one (`Credentials.migrate`: the
  old item is deleted only once the new one reads back).
- **Recording.** `Recorder` writes mono AAC segments of about a minute (cut at
  the first quiet moment after 60 s, 90 s at most) and uploads sealed
  segments while it is still recording, through `/api/sessions` exactly as
  the Mac does, then finalizes with `?archive=none`. It keeps recording with
  the screen locked (`UIBackgroundModes: audio`).
- **Notes and images** go to `/api/devices/captures`.
- **Library.** The account's items live in a SQLite file on the phone
  (`LibraryStore`), kept current by one change feed,
  `GET /api/devices/changes`, which returns what changed since a cursor,
  deletions included (`LibrarySync`). The list reads a page of 50 at a time
  and search runs on the phone (FTS5). A time or a kind typed into it is a
  filter, not words (`SearchQuery`): "meetings last week", "screenshots
  yesterday", "pricing this week". The feed is read on launch, on pull,
  after an upload, and when the live socket (`/api/devices/live`) says another
  device saved something. Once the feed returns something this phone
  captured, its outbox folder goes: the outbox only holds unfinished work.
- **Pictures in the list** are small JPEGs. The phone makes one for each
  image it captures and gives it to the account
  (`PUT /api/devices/captures/{id}/thumb`); other devices' come from
  `?thumb=1`. Thumbnails and fetched originals are kept in Caches
  (`MediaCache`), originals up to 500 MB.
- **Words in pictures.** `TextReader` reads the text in each photo and
  screenshot on the phone (Vision, nothing downloaded). The words are kept
  with the picture, so it searches here whether or not the phone is signed in,
  and `SyncEngine` sends them once to `PUT /api/devices/captures/{id}/text` so
  the Mac, the site and Ask Eavesy can use them too.
- **Ask Eavesy** (`AskView`). The Ask button in the title bar, or a question typed
  into search. The conversation goes to `POST /api/assistant/turn` with
  `features: ["phone"]`; the server searches the account's library itself and
  returns the answer. From a recording's page the question goes to
  `/api/meetings/{id}/chat` and is answered from that recording alone.
- **To do** (`TodoView`). What the user's meetings left open, a group per
  meeting, read with `POST /api/assistant/library` (`action_items`, open) on
  each refresh. A row on the first page says how many; a meeting's name opens
  its page. Read-only for now.
- **Edit, delete, play** (`LibraryWriter`). A synced note opens in the
  editor and is sent back with `PUT /api/devices/captures` and
  `x-if-updated-at`. If the note changed on another device first (409) or was
  deleted there (404), nothing is lost: the account's text stays and the edit
  becomes a new note, and the phone says so. Notes, pictures and recordings
  delete from their page or with a swipe on their row. The row goes at once
  and Undo is offered for 5 seconds before `DELETE /api/devices/captures/{id}`
  or `DELETE /api/devices/sessions/{id}` is sent; other devices drop it through
  the feed. Edits and deletes wait in the library (`pending`) until the account
  has them, so being offline loses neither. A recording plays on its page as it
  streams (`GET /api/devices/sessions/{id}/audio`, or minute by minute with
  `?parts=1` and `?part=N` when it has no single file): play, pause, scrub and
  1×, 1.5×, 2×. Recordings the feed marks as meetings are labelled Meeting.
- **Meetings.** `GET /api/calendar-events` gives the meeting under way or
  starting within 30 minutes; the library shows it with a Record button. That
  recording is sent with `kind: "meeting"` and the event's title, so the
  account links it to the event and its attendees.
- **Screenshots and sharing.** iOS doesn't let an app capture other apps'
  screens. The Screenshot button opens your recent screenshots to pick from,
  and the share extension takes one straight from the screenshot preview.
  The extension saves into the shared outbox (copying files, or sizing them
  from disk with `ImageEncoder`, so it stays well under the extension memory
  limit) and starts the uploads in a background session of its own
  (`com.eavesy.mobile.uploads.share.<uuid>`: two processes can't hold one
  session). Uploads that finish after the sheet has closed wake the app,
  which records them. Not signed in, the items wait for the app.
- **Fast ways in.** Home Screen quick actions, App Intents (Action button,
  Control Center, Shortcuts, Siri), and `eavesy://note|photo|screenshot`
  links. A link never starts a recording: any page or app can open one.
  **Save to Eavesy** is an App Intent that takes an image or text and saves
  and uploads it without opening the app, so a shortcut of "Take Screenshot"
  then "Save to Eavesy" (on the Action button or Back Tap) keeps a
  screenshot in one press.

## Build and run

```bash
cd mobile/EavesyKit && swift test
```

```bash
xcodebuild -project mobile/Eavesy.xcodeproj -scheme Eavesy -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

Or open `mobile/Eavesy.xcodeproj` in Xcode (16 or later) and run. For a real
iPhone, pick your team under Signing & Capabilities for both targets; the App
Group `group.com.eavesy.mobile` must exist in that team.

Against a local server (`EAVESY_LOCAL_TEST=1 bun run dev -- --port 4173` in
`web/`), launch a debug build with `-apiBase http://localhost:4173`. Local
mode has no Clerk for the in-app browser to sign in with, so pair with curl
(`/api/devices/pair/start`, approve with the `eavesy_local_test=1` cookie,
`/api/devices/pair/status`) and pass the token as `-deviceToken <token>`.
Both arguments are read by debug builds only; a debug build that iOS
relaunches in the background (to finish uploads) gets no arguments and keeps
to the server its token came from. Build without `CODE_SIGNING_ALLOWED=NO` for
this: an unsigned build can't write to the Keychain, so the token wouldn't be
kept. Without a signing team, sign to run locally:

```bash
xcodebuild -project mobile/Eavesy.xcodeproj -scheme Eavesy -sdk iphonesimulator CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= build
```

In the simulator, items with no Keychain group land in the App Group's
group, so there the app's "own" token slot and the shared one are the same
item; on a phone the own slot is `TEAMID.com.eavesy.mobile`.

## Testing and releasing

`scripts/smoke.sh` runs the app end to end on a simulator against a stand-in
for the account (`EavesyUITests`), and CI runs it on every change here.
Releases go to TestFlight and App Review from the **Release iPhone app**
workflow on that check alone, with nobody trying the build on a phone; what it
can't cover is listed in [`docs/RELEASING.md`](../docs/RELEASING.md#iphone-app).
The App Store listing is in `store/`.

## Not built yet

What comes next, and why, is in [`docs/plans/mobile.md`](../docs/plans/mobile.md).

- Server semantic search merged into local search; the Drop inbox.
- Live captions while recording; Android.
