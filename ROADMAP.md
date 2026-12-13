# Roadmap

This is the order we expect to work in. It changes as we learn, so treat it as
direction rather than dates. If something here matters to you, say so on an
issue or in [Discussions](https://github.com/williamrogersdev/eavesy/discussions).

Eavesy helps people capture a thought, find it again, ask a question and
use the result in another app. The next releases focus on everyday use.

## Product priorities

### First, make capture predictable

- Check every shortcut for conflicts, show failures and let people test
  actual key presses in their apps. Allow exceptions for individual apps.
- Show where a dictation went. Keep unfinished deliveries recoverable,
  with shortcuts to paste again and undo an unchanged insertion.
- Protect against focus changes, flag slow recognition and recover when a
  microphone changes or disconnects.

### Then, make frequent work easier

- Organize the interface around Capture, Find, Ask and Act. Keep advanced
  tools within reach through search and keyboard navigation.
- Learn names, technical terms, corrections and writing preferences locally
  with review controls. Let people choose a different style per app.
- Search across clipboard history, screenshots and voice notes. Support
  text extraction, combining items, paste formats, reusable templates,
  related captures and app exclusions.
- Remember window geometry. Make setup, diagnostics, storage location,
  release changes and undo easy to find. Use consistent names, transitions,
  loading states and empty states across platforms.

### Next, connect the workflows

Combine chosen captures into prompts, summaries and other reusable outputs.
Continue work across devices and surface decisions and next steps from meetings.

## Phases

### 1. Stop losing recordings (done)

Long recordings survive failures. Segments are persisted locally before upload,
a failed segment no longer stops the recorder, and failed stops are visible in
the HUD. See the Unreleased section of the [CHANGELOG](CHANGELOG.md).

### 2. See what breaks

Errors, slow requests, and failed uploads should be visible to us before a user
reports them. This covers error tracking, the observability dashboards in
[docs/OPERATIONS.md](docs/OPERATIONS.md), and making the Mac app's logs easy to
find and attach to an issue.

### 3. Clean house

Remove code and dependencies that no longer earn their place, tighten lint and
type checks, and keep the test suite fast. A smaller codebase is easier to
contribute to, so this comes before we open the doors wider.

### 4. Open the doors (in progress)

Outside contributors can find work, report problems, and get a review:
contribution guidelines, issue and pull request templates, CODEOWNERS, a
Code of Conduct, Discussions, labels, and a set of small starter issues marked
`good first issue`.

### 5. Harden for scale

Load and abuse testing, rate limits and quotas that hold up under real traffic,
queue and processing backpressure, and documented recovery steps for each
service. The aim is that growth doesn't require heroics.

### Deferred

Further Mac security and cleanup features are on hold while we improve
capture, retrieval and delivery. See the [existing plan](docs/plans/device-security.md).

Ideas that aren't on this list yet belong in
[Discussions](https://github.com/williamrogersdev/eavesy/discussions/categories/ideas).
