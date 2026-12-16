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

## Fixed after the independent review (issue #554)

| Finding | Done |
| --- | --- |
| Macs without `0793713e` could overwrite an agent append once the server took `cap_` ids with no base | `b7c10322`. An edit to a `cap_` ref must carry `x-base-sha256`; without one it is refused (400), exactly as every such edit was before this branch. Mac-born notes (UUID refs) with no base keep last-write-wins for Macs not yet updated. |
| Edits older builds recorded as synced after a 400 stayed lost after upgrading | `c49c7739`. Once, before the first pull of changes, every pulled `cap_` note with a synced mark is sent with a base that matches nothing (`recheck`). The server answers `unchanged`, or 409 with its text and the Mac keeps both. A pull never overwrites a note still waiting for this. No copy is made when the server's text already contains the Mac's (an agent appended while the Mac was behind); a note rewritten elsewhere since the last pull still gets an extra "(this Mac's version)" note. A recheck the server refuses drops the false synced mark, so no later change replaces the edit. |
| Reconnecting a connection orphaned its notes | `b0586612`. When `exchangeCode` revokes the same client's earlier connection for the same user, notes saved by those rows move to the new row. Matched by connection id, never by name, in one batch with the revoke. A connection the user disconnected by hand (settings, or the `sign_out` tool) ends its ownership: reconnecting afterwards does not bring those notes back. |
| The web library list did not mark notes of unknown author | `2c305cfe`. `GET /api/captures` returns `authorRecorded: false` and the list shows "Author not recorded". |
| The web editor retrying a save whose reply was lost got 409 | `2c305cfe`. Text the note already has returns `unchanged` before the conflict check. |
| "word" opened WordPress, "code" opened Code Runner | `7ece008c`. When another app carries the name as a whole word, `choose_app` offers both and opens nothing. |

Permanent tests: `web/test/workers/note-sync-safety.test.ts`, `web/test/workers/mcp-oauth-reconnect.test.ts`, `web/src/lib/filing-and-titles.test.ts`, `cli/test/note-list-mine.test.ts`, and the new cases in `capture_sync.rs` and `spotlight.rs`.

## Open items and decisions

1. **Mac-born notes (UUID refs) still accept no-base edits, last write wins.** **Decided (2026-12-16): keep accepting them for now.** Refusing would strand edits from Macs not yet updated, and an old Mac's edit is the only copy of that text. Revisit once the desktop release with the base-sending sync has been out long enough that update checks show most Macs on it; then refuse no-base edits as `cap_` notes already do.
2. **The Mac fixes reach users only with a desktop release.** They were verified with unit tests in Tauri's mock runtime, not in the real app. Before the release, run `desktop/scripts/vm-test.sh` (`docs/TESTING-ENVIRONMENTS.md`) or check by hand:
   - edit an agent's note on the Mac and confirm it reaches the web;
   - append with an agent while the Mac is offline, edit on the Mac, reconnect, and expect two notes;
   - upgrade over a build that lost an edit and confirm the edit comes back.
3. **The conflict copy is a policy choice.** **Decided (2026-12-16): keep the sibling copy.** It is a note titled "… (this Mac's version)", made with no prompt. It never loses text, shows in every library and needs no new UI. A visible conflict state or an automatic merge for append-only changes can come later if copies turn out to be common.
4. **Whether a real "Reconnect" reuses its OAuth client id is unverified.** **Decided (2026-12-16): no fallback.** The ownership carry-over applies only when the client id matches. A client that registers anew on every reconnect loses edit rights to its earlier notes; the write is refused and nothing is lost. Matching on client name or redirect URIs instead would let a different client claim notes, so it stays out. The user can still edit those notes on the web or the Mac.
5. ~~No idempotency key on `save_note` / `update_note`.~~ **Done in #562** (deployed 2026-12-16). An optional `request_id` makes a retried write land once; a retry whose first call never reported gets a 409 saying to check before sending again (migration 0069, `note_requests`). The CLI sends one per write and retries network errors with it. Still best effort: the `capture.created` webhook and the old R2 object's cleanup after a write (a worker dying between the write and them loses them, as before #562).
6. **The CLI sends the cwd folder name as context by default.** **Decided (2026-12-16): keep it on.** The folder name goes only to the user's own library, and filing is shown and reversible. The CLI prints the project and the word it matched on. A context matching several projects leaves the note unfiled, and `--no-context` or `--project` overrides the default. A project with no match words is matched by its bare name, so "my-web-app" files under "Web"; setting match words on that project fixes it.
7. ~~Edits the server refuses for good stay on that Mac with only a log line.~~ **Done in #563** (deployed 2026-12-16; reaches users with the next desktop release). The library marks such a note "· Not synced", with the reason in its hint, and the mark clears once an edit is taken.

## Migrations and rollout

- **0067** (`saved_by_connection_id`) and **0068** (`note_author`) are additive,
  nullable and need no backfill. **0069** (`note_requests`) is a new table;
  rows are pruned after 7 days.
- `deploy.yml` runs `db:apply:remote` before deploying any Worker, so the
  columns exist before code reads them.
- Rolling back the code leaves the unused columns in place, which is harmless.
- The server changes keep every Mac build working: old builds' edits to
  `cap_` notes are refused as they were before this branch. Ship the server
  first, then the desktop release.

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
