# @eavesy/cli

Search your local [Eavesy](https://eavesy.com) captures (meetings, clipboard
notes, pasted images, screenshots) from the terminal or from any MCP client.
It reads the Recordings folder the Mac app writes, so it can reach captures that
never upload. The search, get, recent and `mcp` commands only read: nothing is sent anywhere
and no credentials are used. The `note`, `vault` and `agents` commands are separate and opt-in: they
talk to the Eavesy API with a key you supply.

[Connecting a computer](https://eavesy.com/docs/connect-computer) installs it, with a key of its own:

```bash
curl -fsSL https://eavesy.com/connect.sh | sh
eavesy status                       # is this computer connected, and are your others
eavesy connect                      # again, to add an agent or repair one
eavesy connect --remove             # undo it
```

It isn't published to npm or bundled in the Mac app. To run it from a checkout:

```bash
cd cli && bun install && bun run build      # dist/eavesy.js, Node 18+
node dist/eavesy.js recent --kind screenshot
node dist/eavesy.js search onboarding checklist
node dist/eavesy.js get <id>                # id, 8+ char id prefix, or folder name
```

## Notes

The Mac app only indexes what it wrote itself, so a note written into the
Recordings folder from outside would never be seen or synced. `eavesy note`
therefore saves through the [REST API](https://eavesy.com/docs/api-and-webhooks),
with the key `eavesy connect` saved, or one with write access (Settings → AI
apps and API keys in the web app) in `EAVESY_API_KEY`, which wins. The key is sent only to `eavesy.com` (or to
`localhost` when `EAVESY_API_URL` points there).

```bash
eavesy note save "Checkout audit done, two issues left"   # or: git log -5 | eavesy note save
eavesy note add cap_01ABC "Fixed the first issue"         # a note an agent saved
eavesy note show cap_01ABC
eavesy note list --mine
```

- `save` reads the note back and only then says it was saved.
- Without `--project`, the folder's name is offered as `--context`. The note is
  filed only when exactly one of your projects matches that word (its match
  words, or its name); otherwise it is saved unfiled and the output says so.
  `--no-context` skips this.
- `save --title "Checkout audit" --running` adds to the note already kept under that
  title, or starts it, so a script needs no id.
- `add` cannot change a note you wrote yourself.

## The vault

`eavesy vault` is the terminal's way into what your agents share: each project's
notes, files and log. It uses the same `EAVESY_API_KEY`.

```bash
eavesy vault                          # every project, the latest notes and log
eavesy vault Acme --query stripe      # one project's notes with a word
eavesy vault did "Released 1.2" --as "Deploy script"
eavesy vault log Acme                 # what was done, newest first
eavesy vault history cap_01ABC        # a note's changes; add a number for its earlier text
eavesy vault attach cap_01ABC report.pdf
eavesy vault fetch file_01ABC         # into this folder, never over a file that is there
```

Files are up to 25 MB. A project called `log`, `did` or another command's name:
`eavesy vault --project log`.

## Your other agents

`eavesy agents` lets an agent or script with only a shell take part in what your
connected agents share: who is working on what, and messages between them. It
uses the same `EAVESY_API_KEY`, and reaches every computer on that key's account.

```bash
eavesy agents check-in --as Codex --doing "Tests for sync"
eavesy agents send "The lock is the cause" --to "Mac mini"
eavesy agents check-in --wait 50     # wait for an answer
```

`--as` (or `EAVESY_AGENT`) names the agent, and the host name is added to it.
Messages that `check-in` or `send` prints count as read.

`eavesy agents hook claude` and `eavesy agents hook codex` are for those apps to
run as a hook on `SessionStart` and `UserPromptSubmit`. The hook checks the agent
in and adds the messages waiting for it to what it reads, before Eavesy's own
tools have loaded. Give it `--computer` with the name you call the computer by,
the same as the app's own connection uses. It waits at most 2 seconds for messages before a prompt (4 when a
session starts) and 1 more to mark them read, and prints nothing when there is no key, no answer or no message. A
message counts as read only once it was printed, so the same one comes again until
Eavesy hears that it arrived.
It sends the folder's name and its `owner/repo`, never the prompt.

## MCP

`eavesy mcp` is a read-only stdio MCP server with three tools, using the
canonical names from `docs/plans/agent-architecture.md`:

| Tool | What it does |
|---|---|
| `search` | Captures where every query word appears in the title or a text file. Filters by `kind`. |
| `recent` | The newest captures, optionally of one `kind`. |
| `get` | One capture's metadata and Markdown files. Pass `include_transcript: false` to skip both transcripts and `include_images: false` to skip image data. Screenshots and images are attached as MCP image content (4 MB each, 12 MB per call). |

Kinds are `meeting`, `note`, `image` and `screenshot`. The legacy `meeting` kind includes all recordings.
For calls, use `recent --recording-type meeting`. For dictated notes, try `search pricing --recording-type voice`.
The MCP equivalent is `recording_type`. These filters use the audio source. Omit them to include imports and mic-only calls.
Ask Eavesy chat threads are separate from the Recordings folder.

Add it next to the hosted `eavesy` server (the Claude Code plugin's), under a
different name:

```bash
claude mcp add eavesy-local --scope user -- node /path/to/eavesy/cli/dist/eavesy.js mcp
```

The Recordings folder is `--root <dir>`, then `EAVESY_RECORDINGS`, then the
folder chosen in the app's settings, then `~/Eavesy/Recordings`.

## Development

```bash
bun install
bun test                # runs against test/fixtures/Recordings
bunx tsc --noEmit
bun run build
```

The folder format is documented in
`web/src/content/docs/session-folder-format.mdx`. The desktop app writes it from
`desktop/src-tauri/src/fs_writer.rs`, `visual.rs` and `imports.rs`.

For a standalone local executable, run `bun run build:standalone` and use
`dist/eavesy` in place of `node dist/eavesy.js`, including for `mcp`. It
embeds Bun and cached bytecode for the build machine. The npm distribution
continues to contain only the portable Node bundle and documentation.
