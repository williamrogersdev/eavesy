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

Right-click the Eavesy menu bar icon and choose **Eavesy Do…**. Type a command
or click Speak, dictate it in US English, stop listening and review the words
before pressing Run. Allow Accessibility for Eavesy in System Settings when
prompted. Speech recognition runs on device and needs an available speech model.

- **Calculate 24 times 7** opens Calculator and highlights each key before
  pressing it. If the display is nonzero or unreadable, review All Clear
  first. Eavesy checks the display against its own arithmetic. Use two whole
  numbers up to seven digits each and one operator.
- **In Calculator, click 2 then click Add then click 3 then click Equals**
  asks you to review each highlighted button. This works with unique, visible,
  named Accessibility buttons in an installed app's focused window.
- **In Calculator, reveal the history sidebar** uses Apple Intelligence on
  supported Macs to suggest one button at a time from visible labels. Each
  press still requires a click. Check the result in the target app.

Click Stop or press Escape to interrupt pending steps. If the target changes
or you click elsewhere, the sequence stops. Completed clicks are not undone.
The helper reads at most 400 elements per step, considers up to 60 button
names for suggestions, and stops after 6 suggestions or 12 explicit buttons.
No input from agents, copied text or recorded meetings can start a run.
Activity records successful button presses without the label or prompt.
