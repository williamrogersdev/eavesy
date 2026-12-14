# Eavesy Desktop

The macOS long-form recorder is a Tauri 2 launcher backed by a Rust core and a
Swift capture sidecar.

## Responsibilities

- `launcher-ui/`: offline Vite UI bundled into the application. Its look and
  copy follow [`DESIGN.md`](DESIGN.md) (palette, mascot, primitives, capture
  lifecycle). `bun run dev` serves the panel at `/` and a primitives gallery
  at `/gallery.html`.
- `swift-audio/`: ScreenCaptureKit + AVAudioEngine capture, rolling AAC/M4A
  segments, full-session archive, sleep/wake recovery, atomic manifests.
- `src-tauri/src/audio.rs`: sidecar lifecycle and event bridge.
- `src-tauri/src/sqlite.rs`: local sessions, segments, retries, and recovery.
- `src-tauri/src/sync.rs`: device pairing, idempotent cloud sessions, uploads,
  multipart transfer, finalization, result polling, and Markdown output.
- `src-tauri/src/settings.rs`: local preferences and Keychain-backed device
  credential access.

Completed recordings live under `~/Eavesy/Recordings/<meeting>/` with
`audio.m4a`, `transcript.md`, and `summary.md`. Pending segment manifests allow
the app to recover after a crash before or during upload.

## Development checks

```bash
cd swift-audio
swift build -c release

cd ../src-tauri
cargo check

cd ..
./scripts/prebuild.sh
cd src-tauri
bunx @tauri-apps/cli build --debug --no-bundle
```

Run the packaged app—not the sidecar directly—to verify microphone and screen
recording, because macOS grants capture permissions to the app bundle. Pair it
from the launcher, record for at least ten minutes, interrupt the network once,
and confirm all three completed files plus the cloud meeting.

For signed distribution, see [BUILD.md](BUILD.md).

## Eavesy Do on macOS

Right-click Eavesy's menu bar icon and choose **Eavesy Do…**. Type a request or
use **Speak** and stop listening. **Plan** uses Apple Intelligence on supported
Macs to propose editable steps. Check the text, destinations and order. **Run**
(⌘ Return) starts the instructions shown. For direct commands, skip Plan.
Speech needs on-device US English recognition. Native control needs Accessibility.

Separate steps with “then” or newlines. Put literal text in double quotes if
it contains “then” or “the result”. Try these commands.

- **Calculate 24 times 7 then write the result into TextEdit** checks the
  displayed result and enters it in a new document under ~/Eavesy/Drafts.
  Use two whole numbers of up to seven digits. Clearing a nonzero or unreadable
  Calculator display requires a click. Save the document in TextEdit to keep edits.
- **In Calendar, click next month then click Today** runs both navigation
  actions automatically. Selected Finder navigation buttons and Calculator
  digits, operators, Equals, Percent and Change sign also run automatically. Other native buttons require review before a press.
- **Search Calendar for lunch** enters text in a single empty toolbar search field.
  Show the field first (Command-F in Calendar). Finder, Notes and Mail also need their search field visible. This does not
  press Return or select a result.
- **Visit www.python.org then type asyncio into Search** fills a visible empty
  field. **Visit example.com then write the page title and link into TextEdit**
  puts a reference to the page in a new draft. Do blocks cross-host frames,
  so some embedded content may be unavailable.
- **Search Wikipedia for pallets** or **Search the web for pallets** opens
  the results in a separate WebKit window. The latter sends the query to Google.

The browser uses a nonpersistent session separate from your signed-in tabs.
Sites can receive typed text immediately. Only use non-sensitive text.
Matching same-host About, Help and Docs links can open automatically. Other
web clicks require review. Ambiguous, covered or changed controls can stop a
run. Only top-level page controls are supported. Check results in the target
app, particularly when a site reacts asynchronously.

Use **Stop** or press Escape to interrupt pending actions. Clicking elsewhere
also interrupts a run. Completed actions remain in place. A plan can contain
12 instructions and at most 36 actions. Native lookup inspects up to 400
elements per window. A single native goal can use up to 6 model suggestions
from the first 60 named buttons. Activity records presses and text entry
without logging labels, text or prompts.
