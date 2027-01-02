# Connecting a computer

`curl -fsSL https://eavesy.com/connect.sh | sh` connects every agent on a Mac or Linux computer with one
approval. The help page is `web/src/content/docs/connect-computer.mdx`.

| Part | Where |
| --- | --- |
| The script: finds agents, writes their settings, undoes it with `--remove` | `web/public/connect.sh` |
| Requests, keys and the list of computers | `web/src/server/computers.ts`, `web/src/routes/api/computers/` |
| Approval page | `web/src/routes/connect/computer.tsx` |
| List and command on the website | `web/src/components/computers.tsx` |
| `eavesy connect` and `eavesy status` | `cli/src/computer.ts` |
| What agents see | `get_account_info` in `workers/mcp/src/index.ts` |

## How it works

1. The script posts the computer's id (random, kept in `~/.config/eavesy/computer`), name and agents. It gets a
   code for the person and a secret for itself. `computer_links` holds hashes of both for 10 minutes.
2. The signed-in person sees the code, the agents and a warning if the request came from another network, and
   picks a name and access.
3. The script collects with its secret. Keys are made at that moment, one per agent, and stored only as hashes.
   Someone with the link alone gets nothing, and a second collect gets nothing.

Each key is an ordinary `mcp_tokens` row with `computer_id`, `computer`, `computer_host` and `app`. It expires after
90 days without use.

## Rules

- Connecting a computer again replaces only that computer's keys. Notes, tasks and messages move to the new ones.
- The computer's name is the default for `check_in`. What an agent says itself wins. A claude.ai connector has no
  computer, because one connection serves every computer.
- The script never prints a key, puts one in a process list where it can avoid it, or writes one through a link.
- Claude Code refuses a key on stdin inside its own session, because its prompt can't show the server. The script stops
  there and asks the person to run it. Don't work around that by passing the key another way.
- The message hook (`eavesy agents hook`) is found again by the command's path and "agents hook". The Mac app's
  hooks in the same files are left alone.
- Nothing needs Node. Without it, `~/.local/bin/eavesy` is a few lines of shell (`fetch_script` in `connect.sh`) that only run
  the hook: the server writes the text (`POST /v1/agents/hook`, `cli/src/agent-hook-text.ts`), and the prompt is not sent.
  Settings are then changed with `osascript` on a Mac and Python on Linux. Running it again with Node puts the whole command there.
- A settings file it can't parse is left as it was.
- Its rules block holds at least what `desktop/src-tauri/src/agents/defaults.md` says; `cli/test/connect.test.ts` checks that.
  It is skipped where the Mac app already wrote its own, and the app takes it out when it adds its own.
- The app's **Connect this Mac** button (`connect_computer` in `desktop/src-tauri/src/agents/connect.rs`) opens
  Terminal with the copy of `connect.sh` built into the app, which still downloads the `eavesy` command from the site. It needs a window
  of its own because Claude Code takes a connection only from the person.
- `web/vite.config.ts` builds the `eavesy` command into `public/cli/eavesy.js`, so the script always installs the
  version that was deployed.

## Testing it

`bun scripts/connect-test/run.ts` does it all by itself, on a throwaway home folder and database. It installs today's
Claude Code, Codex and Gemini CLI, runs the command, presses Allow, sends a message from a second computer, and checks
that it reaches Claude Code and Codex with their next prompt. `model.ts` plays the Claude and OpenAI models, so there is
no account or key. Run inside Claude Code it leaves out Claude Code, which takes no connection from its own session.

`.github/workflows/connect-test.yml` runs it on a clean Mac and a clean Linux computer, and presses **Connect this Mac**
in the real app there: on pull requests that touch this, every day, and by hand.

The live site: start that workflow by hand with `live` on. A clean Mac runs the command from eavesy.com, under the name
`Test Mac <run id>-<attempt>`. Within 10 minutes, allow it for a test account with
`scripts/test-accounts.mjs approve-computer 'name=Test Mac <run id>-<attempt>' mate`. Afterwards run `sign-out mate`.
