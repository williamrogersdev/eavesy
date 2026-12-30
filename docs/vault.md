# The vault

The vault is where a person's agents keep what they know and what they did, and
where they look first. The person sees the same thing under **Vault** in the web
app. It is built on what Eavesy already has: notes are the library's notes, and
places are the person's projects.

| Part | What it is |
| --- | --- |
| Project | A place with its own notes and log. Agents make one with `create_project` when the user names a new one. |
| General | Whatever has no project. An agent that isn't sure leaves a note here, and `set_project` moves it later. `open_vault` says `may_belong_to` when exactly one project fits. |
| Note | Markdown. `[[Title]]` or `[[id]]` links to another note, and each note lists what links to it. |
| File | Anything up to 25 MB, kept with a note. 50 files a note, 2 GB an account. |
| Log | What happened, newest first: every change to a note, what agents say they did (`log_work`), and what they did on [shared tasks](shared-tasks.md). |

## What agents use

| To | MCP | CLI | API |
| --- | --- | --- | --- |
| Look around | `open_vault` | `eavesy vault [project]` | `GET /v1/vault` |
| Read a note, a file or an earlier version | `get` | `eavesy vault history <note> [n]`, `fetch` | `GET /v1/items/{id}`, `/v1/files/{id}` |
| Keep a note | `save_note` with `add_to_existing`, `update_note` | `eavesy note save --running` | `POST /v1/notes`, `PATCH /v1/notes/{id}` |
| Keep a file | `attach_file` | `eavesy vault attach` | `POST /v1/notes/{id}/files` |
| Say what was done | `log_work` | `eavesy vault did` | `POST /v1/vault/log` |
| See what happened | `vault_log` | `eavesy vault log` | `GET /v1/vault/log` |
| Make a project | `create_project` | `eavesy vault project` | `POST /v1/projects` |

Eavesy's own assistant on the Mac has `open_vault` and `keep_note`, and is told
to write there instead of in TextEdit or on the clipboard.

A connection in *Recall* mode writes when the user asks. In *Recall
and remember* it keeps notes and logs its work without being asked. The person
picks when an agent signs in, with taking notes picked to begin with, and the
Library asks once about each connection that still waits (the Vault page keeps offering it).

## Rules

- **An agent may change any note an agent of the same account saved.** Notes the
  person wrote are refused. In a project, one title is one note, whichever agent
  began it.
- **A rewrite never loses text.** The version before it is kept and can be read
  or brought back. Adding to a note keeps no version, since nothing is lost. A
  person's saves within ten minutes are one version.
- **The log is written with the change**, in one database transaction, with the
  agent's name and its connection. Nothing edits or removes entries, except
  deleting the note or the account they belong to.
- **Files are only ever downloads.** They are stored and served as attachments,
  never shown as a page. Links for upload and download are signed and last 15
  minutes, and an upload link works once.
- **Only the person removes** files and notes. No agent tool deletes.
- Everything belongs to one account. A project shared with a team shares its
  name and description, not the notes, files or log in it.

## Where it lives

- `web/src/server/vault.ts` has the rules. The MCP server (`workers/mcp/src/vault.ts`),
  the API and the web app (`web/src/routes/api/vault/`) all go through it.
- `vault_log` holds the log and, in `r2_key`, where earlier versions are. `note_files`
  holds the files (migration 0080). Texts and files are in R2.
- Removing a note or an account removes its files and versions from R2 in the
  cleanup job (`web/src/server/processing/cleanup.ts`).
