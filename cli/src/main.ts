import { serveStdio, summarize } from './mcp';
import { getCapture, isKind, KINDS, RECORDING_TYPES, recent, resolveRoot, search, type Capture, type Kind } from './store';
import { runAgents } from './agents';
import { runConnect, runStatus } from './computer';
import { NoteError, type NoteIo, runNote } from './notes';
import { runVault } from './vault';
import { VERSION } from './version';

export const USAGE = `eavesy ${VERSION}: your local Eavesy captures, for you and your agents

Connect this computer's agents to your Eavesy account, all at once:
  eavesy connect [--name <name>]  Find them, and approve once in the browser
  eavesy connect --remove         Undo it
  eavesy status                   Whether this computer is connected, and your others

Usage:
  eavesy mcp                      Run a read-only stdio MCP server (search, get, recent)
  eavesy search <query…>          Search titles, notes, summaries and transcripts
  eavesy get <id>                 Print one capture (id, id prefix or folder name)
  eavesy recent [--kind <kind>]   List recent captures, newest first

Notes in your Eavesy library (these need \`eavesy connect\`, or an API key in EAVESY_API_KEY):
  eavesy note save [text…]        Save a note; with no text, reads what is piped in
  eavesy note add <id> [text…]    Add to the end of a note an agent saved
  eavesy note show <id>           Print a note, its project and who saved it
  eavesy note list [--mine]       List notes; --mine keeps the ones this key saved

The vault your agents share: each project's notes, files and log (also EAVESY_API_KEY):
  eavesy vault [project]          What is in it, or in one project; --query finds notes
  eavesy vault log [project]      What was done, newest first
  eavesy vault did [text…]        Log what you did
  eavesy vault history <note> [n] A note's changes, or its text before change n
  eavesy vault attach <note> <file>  Keep a file with a note
  eavesy vault fetch <file> [path]   Download a file kept with a note
  eavesy vault project <name>     Make a project, or share one with --team

Your other agents, on any computer signed in to the same account (also EAVESY_API_KEY):
  eavesy agents check-in          Who is working on what, and messages for you
  eavesy agents send [text…]      Message them; with no text, reads what is piped in
  eavesy agents hook claude|codex Run by those apps before each prompt: gives the agent its messages

Options:
  --root <dir>     Recordings folder (default: the app's setting, then ~/Eavesy/Recordings)
  --kind <kind>    ${KINDS.join(' | ')}
  --recording-type <type>  ${RECORDING_TYPES.join(' | ')}
  --limit <n>      Maximum results (default 20)
  --title <text>   note save: a title (default: the note's first line)
  --running        note save: add to the note already kept under this title, if there is one
  --project <name> note save, vault did: file it under this project; note list: only that project
  --context <text> note save: words a project may match (default: this folder's name)
  --no-context     note save: do not offer a context, so the note stays unfiled
  --query <words>  vault: only notes with all of these words
  --agent <name>   vault log: only what this agent did
  --before <time>  vault log: only before this time, for the next page
  --about <text>   vault project: what it is
  --team           vault project: let everyone in your team work in it
  --as <name>      agents, vault: the agent's name (default: EAVESY_AGENT, then "CLI")
  --computer <c>   agents: this computer (default: its host name)
  --doing <text>   agents check-in: what you are working on
  --wait <sec>     agents check-in: wait up to 50 seconds for a message
  --to <who>       agents send: an agent or computer, or everyone (default: those on the same work)
  --reply-to <id>  agents send: the message you are answering
  --json           Machine-readable output
  -h, --help       Show this help
  -v, --version    Show the version

Add it to Claude Code next to the hosted Eavesy server:
  claude mcp add eavesy-local --scope user -- node /path/to/eavesy/cli/dist/eavesy.js mcp
`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  /** For `note`: the network, piped input and the working folder. */
  fetch?: typeof fetch;
  readStdin?: () => Promise<string | undefined>;
  cwd?: string;
  gitRemote?: NoteIo['gitRemote'];
  /** How this command was started, for an agent to run it again. */
  self?: string;
  sleep?: (ms: number) => Promise<void>;
  requestId?: () => string;
  hostname?: string;
}

interface Parsed {
  positionals: string[];
  flags: Record<string, string | true>;
}

const VALUE_FLAGS = new Set(['root', 'kind', 'limit', 'recording-type', 'title', 'project', 'context', 'as', 'computer', 'doing', 'wait', 'to', 'reply-to', 'name', 'query', 'agent', 'before', 'about']);
const BOOLEAN_FLAGS = new Set(['json', 'help', 'version', 'mine', 'remove', 'no-context', 'running', 'team']);

export function parseArgs(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') flags.help = true;
    else if (arg === '-v') flags.version = true;
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (!VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name)) throw new UsageError(`unknown option: --${name}`);
      if (eq !== -1) flags[name] = arg.slice(eq + 1);
      else if (VALUE_FLAGS.has(name)) {
        const value = argv[++i];
        if (value === undefined) throw new UsageError(`--${name} needs a value`);
        flags[name] = value;
      } else flags[name] = true;
    } else positionals.push(arg);
  }
  return { positionals, flags };
}

class UsageError extends Error {}

function flagString(flags: Parsed['flags'], name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function kindFlag(flags: Parsed['flags']): Kind | undefined {
  const kind = flagString(flags, 'kind');
  if (kind === undefined) return undefined;
  if (!isKind(kind)) throw new UsageError(`--kind must be one of: ${KINDS.join(', ')}`);
  return kind;
}

function recordingFlag(flags: Parsed['flags']) {
  const value = flagString(flags, 'recording-type');
  if (value === undefined) return undefined;
  const type = RECORDING_TYPES.find((item) => item === value);
  if (!type) throw new UsageError('Invalid --recording-type');
  return type;
}

function limitFlag(flags: Parsed['flags']): number | undefined {
  const raw = flagString(flags, 'limit');
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a positive whole number');
  return limit;
}

function line(capture: Capture): string {
  const date = capture.date.slice(0, 16).replace('T', ' ');
  return `${capture.id}  ${date}  ${capture.kind.padEnd(10)}  ${capture.title}`;
}

export async function run(argv: string[], io: Io): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { positionals, flags } = parsed;
  const [command, ...rest] = positionals;
  if (flags.version) {
    io.out(`${VERSION}\n`);
    return 0;
  }
  if (flags.help || !command || command === 'help') {
    io.out(USAGE);
    return command || flags.help ? 0 : 2;
  }

  if (command === 'connect' || command === 'status') {
    try {
      return await (command === 'connect' ? runConnect : runStatus)(flags, io);
    } catch (error) {
      io.err(`eavesy: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof NoteError ? error.code : 1;
    }
  }

  // Notes and messages go over the API, so they need no Recordings folder.
  if (command === 'note' || command === 'agents' || command === 'vault') {
    try {
      return await (command === 'note' ? runNote : command === 'vault' ? runVault : runAgents)(rest, flags, io);
    } catch (error) {
      if (error instanceof NoteError) {
        io.err(`eavesy: ${error.message}\n`);
        return error.code;
      }
      io.err(`eavesy: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  try {
    const root = resolveRoot({ root: flagString(flags, 'root'), env: io.env });
    const json = flags.json === true;
    switch (command) {
      case 'mcp':
        await serveStdio(root);
        return 0;

      case 'search': {
        const query = rest.join(' ');
        if (!query.trim()) throw new UsageError('search needs a query');
        const hits = search(root, query, { kind: kindFlag(flags), recordingType: recordingFlag(flags), limit: limitFlag(flags) });
        if (json) io.out(`${JSON.stringify(hits.map((h) => ({ ...summarize(h.capture), matchedIn: h.matchedIn, snippet: h.snippet })), null, 2)}\n`);
        else if (hits.length === 0) io.err(`No captures match "${query}" in ${root}\n`);
        else for (const hit of hits) io.out(`${line(hit.capture)}\n    ${hit.snippet}\n`);
        return 0;
      }

      case 'recent': {
        const captures = recent(root, { kind: kindFlag(flags), recordingType: recordingFlag(flags), limit: limitFlag(flags) });
        if (json) io.out(`${JSON.stringify(captures.map(summarize), null, 2)}\n`);
        else if (captures.length === 0) io.err(`No captures in ${root}\n`);
        else for (const capture of captures) io.out(`${line(capture)}\n`);
        return 0;
      }

      case 'get': {
        if (rest.length !== 1) throw new UsageError('get needs exactly one id');
        const capture = getCapture(root, rest[0]);
        if (!capture) {
          io.err(`No capture with id ${rest[0]} in ${root}\n`);
          return 1;
        }
        if (json) {
          io.out(`${JSON.stringify({ ...summarize(capture), files: capture.files, text: capture.text }, null, 2)}\n`);
          return 0;
        }
        io.out(`# ${capture.title}\n\nid: ${capture.id}\nkind: ${capture.kind}\ndate: ${capture.date}\nfolder: ${capture.folder}\n`);
        const media = capture.files.filter((f) => f.role !== 'text');
        if (media.length) io.out(`files:\n${media.map((f) => `  ${f.path}`).join('\n')}\n`);
        for (const [name, body] of Object.entries(capture.text)) io.out(`\n--- ${name} ---\n${body.trimEnd()}\n`);
        return 0;
      }

      default:
        throw new UsageError(`unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    io.err(`eavesy: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
