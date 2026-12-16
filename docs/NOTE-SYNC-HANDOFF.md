# Notes between people, Macs and agents: handoff

Branch `claude/eavesy-design-agent-rework-5beb99`, base `9e02be10`. This
document covers the fixes made after the independent review of this branch
(the review's own file lives outside the repo). The earlier commits on the
branch (library, note composer, agent notes over MCP/REST/CLI, list markers,
the launcher) are described in their commit messages.

## The two data-loss bugs

### 1. A Mac edit to a note made on the server was dropped

A note made by an agent, the web composer or another Mac has no id of the
Mac's own, so the Mac addresses it by the server id (`cap_…`).

- **Before:** `PUT /api/devices/captures` accepted only UUIDs and answered 400.
  The Mac treated 400 as "never sendable" and recorded the edit as synced. The
  next change from elsewhere then overwrote it on the Mac. The edit was lost on
  both sides with no error shown.
- **Server fix (`facd247b`):** the PUT also accepts a `cap_` id. It is looked up
  only among the caller's own notes that are not deleted, so another user's id
  returns 404.
- **Mac fix (`0793713e`):**
  - A note's hash is recorded as synced only after a 2xx.
  - A permanent refusal (400/404/413/415) goes into `unsent_edits`, keyed by
    the hash of the refused text. That edit is not resent until its text
    changes, and nothing from elsewhere overwrites it, because `apply_edit`
    still sees a local edit that is not synced.

### 2. A stale Mac edit overwrote newer text

A Mac PUT carried no precondition, so it overwrote anything added after the Mac
last read the note: an agent's `update_note` append, or an edit on the web or
on another Mac.

- **Server:**
  - The Mac now sends `x-base-sha256`, the hash of the text its edit started
    from. A value that is not 64 hex characters returns 400.
  - If the stored text no longer has that hash, the server answers 409 with
    `{error, id, text, sha256, updatedAt}`. The check runs again inside the
    replace retry loop.
  - Sending the same text again still returns `unchanged`, whatever base it
    names. This is how a retry whose reply was lost works.
- **Mac, on a 409 with text:** neither side is overwritten.
  1. This Mac's text is first written durably as a new local note titled
     "<title> (this Mac's version)". It uploads like any new note.
  2. The original note then takes the server's text and is recorded as synced.
  3. `conflict_copies` makes a pass that was cut short between steps 1 and 2
     copy the text only once.
- **Hardened in `2caba57d`:**
  - A note whose text is only in R2 (stored before the row kept it) is checked
    against the R2 text, never against an empty string.
  - The Mac re-reads the note before making the copy and again before
    replacing it. Text typed while the PUT was in flight is never overwritten:
    the pass does nothing and the next one sends the newer text.
- **Mac, on anything else:** a 409 without text (a write was in flight), a
  conflict body whose hash does not match its text, 429, 403, 5xx or a
  network failure all leave the edit queued and unsynced.

### Regression coverage

**Worker tests:** `web/test/workers/note-sync.test.ts` (13 tests) covers:

- notes from an agent, from the web and from a Mac;
- ids belonging to another user, and malformed ids;
- stale edits against an agent append and against a web edit;
- an idempotent resend;
- a malformed base;
- the old no-base behaviour;
- a byte-exact Unicode/CRLF round trip;
- a note whose text is only in R2;
- legacy attribution;
- one end-to-end flow: web Markdown → search → agent read → Mac edit → agent
  note and append → stale Mac refused with the text to keep.

**Rust tests:** in `desktop/src-tauri/src/capture_sync.rs`, run against a
wiremock server:

- an edit to a server-born note sent by its id with its base;
- each permanent refusal: never synced, not resent, not overwritten, resent
  once it changes;
- a conflict keeps both versions and copies once;
- a cut-short conflict does not copy twice;
- text typed while a conflicting edit was in flight is kept;
- busy 409, a bad conflict body, 500, 429 and 403 leave the edit queued;
- a network failure leaves the edit queued.

## Other review findings

| Finding | Done |
| --- | --- |
| Pre-branch agent notes look like the user's (`unknownOwner` was dead code) | `3f507f57`, with listings and search in `bde19fd2`. Migration **0068** adds the nullable `captures.note_author`, with no backfill. The web composer sets `'person'`. A web note with neither a person mark nor a saving connection is reported as *author not recorded* (MCP/REST `author_recorded: false`, the note page, the CLI) instead of "you". The `update_note` refusal for such a note now says why. Access is unchanged. Nothing historic is guessed. |
| "eavesy and eavesy-desktop" filed under the Mac app | `34b82a90`. Only a mention inside a longer match goes to the longer project. An independent mention still counts, so the text is ambiguous and the note is left unfiled with both candidates. |
| `update_note` never retitled | `319ea58c`. A title that was the first line now follows the text. A title chosen at save is kept. |
| `note list --mine` filtered after the limit | `ad047d92`. Asks for the server maximum (50) and keeps `--limit`. |
| CLI `add` verification failed falsely under a concurrent append, and a retry added the text twice | `ad047d92`. Checks that the note contains the addition. A failed read back says not to resend. |
| Note page kept its saved copy after a reload | `16f20d4a`. The saved text covers only the copy that was on screen when it was saved. |

## Open: decisions and blockers, not shipped silently

1. **Macs older than this branch keep last-write-wins.**
   - They send no `x-base-sha256`, so they can still overwrite an agent append.
   - Their edits to server-born notes now succeed instead of being dropped.
   - Fully closing the gap needs a desktop release, and then refusing PUTs
     that carry no base. That would break un-updated Macs, so it is a policy
     choice. **Options:**
     - (a) keep accepting with no base (current);
     - (b) refuse no-base PUTs to notes an agent has changed since the Mac's
       last pull;
     - (c) refuse all no-base PUTs once most Macs have updated.
2. **The Mac fix is verified only by unit tests.** The real app was not run.
   `desktop/scripts/vm-test.sh` (`docs/TESTING-ENVIRONMENTS.md`) should be run
   before a desktop release, or the release checked by hand:
   - edit an agent's note on the Mac and confirm it reaches the web;
   - append with an agent while the Mac is offline, edit on the Mac, reconnect,
     and expect two notes.
3. **The conflict copy is a policy choice.** The current behaviour is a sibling
   note titled "… (this Mac's version)" and no prompt. **Alternatives:**
   - a visible conflict state on the note;
   - an automatic merge when the server text is the base plus a suffix (the
     common agent-append case);
   - a copy made on the server.
4. **Reconnecting a connection orphans its notes.**
   - OAuth `exchangeCode` makes a new `mcp_tokens` row and revokes the old
     one. Notes owned by the old id can no longer be changed by the
     reconnected client.
   - This fails safe: the client is refused and nothing is lost.
   - **Options:**
     - (a) record the successor row when the old one is replaced, and let
       ownership follow that chain;
     - (b) own by `(userId, clientId)`. This widens access to any token of
       that client, so it is not done without a decision.
5. **The CLI sends the cwd folder name as context by default.** Filing never
   guesses, because an ambiguous or missing match leaves the note unfiled. The
   open question is whether the default should be opt-in.

## Migrations and rollout

- **0067** (`saved_by_connection_id`) and **0068** (`note_author`) are additive,
  nullable and need no backfill.
- `deploy.yml` runs `db:apply:remote` before deploying any Worker, so the
  columns exist before code reads them.
- Rolling back the code leaves the unused columns in place, which is harmless.
- The server changes are backward compatible with every Mac build. Ship the
  server first, then the desktop release.

## Checks run locally

- web: `tsc --noEmit`, `bun run lint`, `bun test src` (1166 pass),
  `bun run test:workers` (746 pass, 12 skipped), and `bun run build` with CI's
  placeholder Clerk key.
- cli: `bun test` (43 pass).
- `scripts/check-migrations.sh` passes.
- desktop (`SDKROOT=…/MacOSX26.5.sdk`): `cargo clippy --all-targets -D warnings`
  is clean; `cargo test` passes (906, 12 ignored).

## Review steps

```bash
git log --oneline 9e02be10..HEAD
git show facd247b   # server: cap_ ids, x-base-sha256, 409 with text
git show 0793713e   # Mac: synced only on 2xx, unsent edits, keep both
git show 3f507f57   # attribution marker, migration 0068
cd web && node_modules/.bin/vitest run -c vitest.workers.config.ts test/workers/note-sync.test.ts
cd desktop/src-tauri && cargo test --offline --lib -- capture_sync::
```
