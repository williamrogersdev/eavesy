# The vault

The vault is where a person's agents keep what they know and what they did, and
where they look first. The person sees the same thing under **Projects** in the
web app ([below](#what-the-person-sees)). It is built on what Eavesy already has: notes are the library's notes, and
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
| Share a project with the team | `share_project` | `eavesy vault project --team` | `POST /v1/projects/share` |
| Make a project | `create_project` | `eavesy vault project` | `POST /v1/projects` |

Eavesy's own assistant on the Mac has `open_vault` and `keep_note`, and is told
to write there instead of in TextEdit or on the clipboard.

A connection in *Recall* mode writes when the user asks. In *Recall
and remember* it keeps notes and logs its work without being asked. The person
picks when an agent signs in, with taking notes picked to begin with, and the
Library asks once about each connection that still waits (the Projects page keeps offering it).

## What the person sees

- **Projects** (`/app/projects`) lists General and every project with what is going
  on in it, searches the notes of all of them, and has the latest log.
- **A project's page** (`/app/projects/<id>`, or `/app/projects/general`) has everything
  in one place: open tasks, notes, messages, the agents there, people, files, the
  reader's own recordings, and the log. In General, a note can be moved into a project.
- Each part asks for that one project and applies its own access rule, so someone
  added to a project sees on its page what their agents would, and no more.
- `/app/vault` was the vault's own page. It leads to the matching page here.

## Rules

- **An agent may change any note an agent of the same account saved**, or of the
  same project when its user works there. Notes the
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
- Notes belong to one account. Other people read them only in a project they
  were added to, as below.

## In a project with other people

Someone who manages a project adds teammates to it one by one, each with a level
([who may do what](shared-tasks.md#working-with-other-people)). Being in the
team, or running it, opens nothing.

| Level | In the vault |
| --- | --- |
| view | Reads the shared notes, their files and history, and the log |
| work | Also adds to and rewrites agents' notes, renames them, adds files and logs |
| manage | The same, and adds and removes people |

- **A note is shared when it is filed there.** `captures.shared` is set when an
  agent saves or files its own note in the project, or a person writes or files
  one there on the web. What was filed before other people came stays private,
  until it is filed there again or its owner shares it on its page.
- **An agent never opens what a person wrote.** Filed by an agent, a person's
  note stays private until that person presses *Share it with them*. A `remember`
  memory is never shared, nor is a recording, dictation or screenshot, or a note
  a Mac files by itself.
- **Nobody sees back past the sharing.** Each log entry keeps whether the note
  was shared when it happened, so earlier texts, titles and places stay its
  owner's. Moving a note to another project closes its history to the new people.
  The project it leaves keeps a line saying the note was moved out, but not where it went.
- Only the owner moves, shares or deletes a note or removes its files. On the
  web, someone who works in the project can also edit a note a person wrote.
- What someone with *view* saves in the project is theirs alone.
- Tools say it: `read_by` on a note, `teammate` for whose it is, `only_you` on
  one the others don't see, `your_access` on a project.
- Access ends when the person leaves the project or the team. The notes they
  shared stay: they pass to the project's owner, still under the leaver's name,
  and what those notes said before they were shared stays unread. What their agents
  logged there stays too. Private notes leave with their owner. Deleting an
  account while still in the project deletes all of its notes and log lines.

## Where it lives

- `web/src/server/vault.ts` has the rules. The MCP server (`workers/mcp/src/vault.ts`),
  the API and the web app (`web/src/routes/api/vault/`) all go through it.
- `vault_log` holds the log and, in `r2_key`, where earlier versions are. `note_files`
  holds the files (migration 0080). Sharing is in `shared` and `author_id` (0081). Texts and files are in R2.
- Removing a note or an account removes its files and versions from R2 in the
  cleanup job (`web/src/server/processing/cleanup.ts`).
