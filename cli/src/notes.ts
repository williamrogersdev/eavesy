// `eavesy note …`: save a note to the user's Eavesy library, add to one, and read
// it back, through the hosted REST API. The Mac app only indexes what it wrote
// itself, so a note written into the Recordings folder would never be seen or
// synced; the API is the one write path that exists. It needs an API key the
// user made (EAVESY_API_KEY). Nothing here creates one, and the key is sent only
// to the Eavesy API.

export const DEFAULT_API_URL = 'https://mcp.eavesy.com/v1';

export interface NoteIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Everything piped in, or undefined when stdin is a terminal. */
  readStdin?: () => Promise<string | undefined>;
  /** The folder the command runs in: its name is the default context. */
  cwd?: string;
}

export class NoteError extends Error {
  constructor(
    message: string,
    public readonly code = 1,
  ) {
    super(message);
  }
}

interface Flags {
  [name: string]: string | true | undefined;
}

interface Saved {
  id: string;
  title: string;
  project: string | null;
  url?: string;
  saved_by?: string;
  updated_at?: string;
  project_from_context?: boolean;
  project_matched_on?: string;
  project_candidates?: { project: string; matched_on: string }[];
  note?: string;
}

interface Item extends Saved {
  kind: string;
  created_at: string;
  text?: string | null;
  saved_by_this_connection?: boolean;
  /** False on a web note saved before Eavesy recorded who saves one: the user or an assistant. */
  author_recorded?: boolean;
}

/** The API's address: Eavesy's own, or a local one for development. Anything else never gets the key. */
export function apiUrl(env: NoteIo['env']): string {
  const raw = (env.EAVESY_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new NoteError(`EAVESY_API_URL is not a URL: ${raw}`, 2);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  const eavesy = url.protocol === 'https:' && (url.hostname === 'eavesy.com' || url.hostname.endsWith('.eavesy.com'));
  if (!local && !eavesy) throw new NoteError(`EAVESY_API_URL must be an eavesy.com address over https, or localhost: ${raw}`, 2);
  return raw;
}

function client(io: NoteIo) {
  const key = io.env.EAVESY_API_KEY?.trim();
  if (!key) {
    throw new NoteError(
      'Saving a note needs an API key with write access. Make one in the Eavesy web app under Settings → AI apps and API keys, then set EAVESY_API_KEY for this shell.',
      2,
    );
  }
  const base = apiUrl(io.env);
  const send = io.fetch ?? fetch;
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    let response: Response;
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new NoteError(`Could not reach Eavesy at ${base}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!response.ok) {
      const message = parsed?.error?.message ?? `the request failed (${response.status})`;
      const hint =
        response.status === 401 ? ' Check EAVESY_API_KEY.' : response.status === 403 && /read-only|write access/i.test(message) ? ' The key needs write access.' : '';
      throw new NoteError(`${message}${hint}`);
    }
    return parsed as T;
  };
}

const flag = (flags: Flags, name: string) => (typeof flags[name] === 'string' ? (flags[name] as string) : undefined);

/** The note's text: the words after the command, or what was piped in when there are none (or a lone "-"). */
async function textFrom(words: string[], io: NoteIo): Promise<string> {
  const typed = words.join(' ');
  if (typed.trim() && typed.trim() !== '-') return typed;
  const piped = await io.readStdin?.();
  if (piped?.trim()) return piped;
  throw new NoteError('Give the note as words after the command, or pipe it in.', 2);
}

/** The folder's own name, as the context a project may be set to match. */
function folderContext(cwd: string | undefined): string | undefined {
  const name = cwd?.split(/[\\/]/).filter(Boolean).pop();
  return name ? name.slice(0, 300) : undefined;
}

function filing(saved: Saved): string {
  if (saved.project_candidates?.length) {
    return `Not filed: it matches ${saved.project_candidates.map((c) => `"${c.project}" (on "${c.matched_on}")`).join(' and ')}. File it with --project, or in Eavesy.`;
  }
  if (saved.project_from_context) return `Filed under "${saved.project}", matched on "${saved.project_matched_on}".`;
  if (saved.project) return `Filed under "${saved.project}".`;
  return 'Not filed under a project.';
}

/** The most notes the server lists at once. */
const MAX_LISTED = 50;

/**
 * Reads the note back and compares it with what was sent, so "saved" is only
 * said of text the library now holds.
 */

async function verify(api: ReturnType<typeof client>, id: string, expected: (text: string) => boolean, advice = ''): Promise<Item> {
  let item: Item;
  try {
    item = await api<Item>('GET', `/items/${encodeURIComponent(id)}`);
  } catch (error) {
    // The write itself was accepted: whoever retries must know that.
    if (!advice) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new NoteError(`The note ${id} was accepted, but reading it back failed (${reason}). ${advice}`);
  }
  if (typeof item.text !== 'string' || !expected(item.text)) {
    throw new NoteError(`The note ${id} was accepted, but reading it back did not return the text sent. Open ${item.url ?? 'it in Eavesy'} to check.${advice ? ` ${advice}` : ''}`);
  }
  return item;
}

export async function runNote(args: string[], flags: Flags, io: NoteIo): Promise<number> {
  const [action, ...rest] = args;
  const json = flags.json === true;
  const print = (value: unknown, text: string) => io.out(json ? `${JSON.stringify(value, null, 2)}\n` : text);
  switch (action) {
    case 'save': {
      const text = await textFrom(rest, io);
      const project = flag(flags, 'project');
      // A project named by hand wins. Otherwise the folder's name is offered as context, which files the
      // note only when exactly one project matches it.
      const context = project || flags['no-context'] === true ? undefined : flag(flags, 'context') ?? folderContext(io.cwd);
      const api = client(io);
      const saved = await api<Saved>('POST', '/notes', {
        text,
        ...(flag(flags, 'title') ? { title: flag(flags, 'title') } : {}),
        ...(project ? { project } : {}),
        ...(context ? { context } : {}),
      });
      const item = await verify(api, saved.id, (stored) => stored === text, 'The note was saved, so do not send it again: that would save a second copy.');
      print({ ...saved, verified: true, updated_at: item.updated_at }, `Saved and read back: "${saved.title}" (${saved.id})\n${filing(saved)}\n${saved.url ?? ''}\n`);
      return 0;
    }
    case 'add': {
      const [id, ...words] = rest;
      if (!id) throw new NoteError('note add needs the id of a note this key saved, then the text.', 2);
      const text = await textFrom(words, io);
      const api = client(io);
      const updated = await api<Saved>('PATCH', `/notes/${encodeURIComponent(id)}`, { text });
      // Contains, not ends with: another writer may have added to the note right after this.
      const item = await verify(api, id, (stored) => stored.includes(text.trim()), 'The addition was accepted, so do not send it again: that would add it twice.');
      print({ ...updated, verified: true }, `Added and read back: "${updated.title}" (${id}), now ${item.text?.length ?? 0} characters\n${updated.url ?? ''}\n`);
      return 0;
    }
    case 'show': {
      const [id] = rest;
      if (!id) throw new NoteError('note show needs an id.', 2);
      const item = await client(io)<Item>('GET', `/items/${encodeURIComponent(id)}`);
      if (item.kind !== 'note') throw new NoteError(`${id} is not a note.`);
      print(
        item,
        `# ${item.title}\n\nid: ${item.id}\nproject: ${item.project ?? '(none)'}\nsaved by: ${item.saved_by ? `${item.saved_by}${item.saved_by_this_connection ? ' (this key)' : ''}` : item.author_recorded === false ? 'not recorded (you or an assistant)' : 'you'}\nupdated: ${item.updated_at ?? item.created_at}\n\n${(item.text ?? '').trimEnd()}\n`,
      );
      return 0;
    }
    case 'list': {
      const limit = Number(flag(flags, 'limit') ?? '20');
      // --mine filters what the server returns, so it asks for the most it will give, then keeps the first `limit`.
      const query = new URLSearchParams({ kinds: 'note', limit: String(flags.mine === true ? MAX_LISTED : limit) });
      if (flag(flags, 'project')) query.set('project', flag(flags, 'project') as string);
      const { items } = await client(io)<{ items: Item[] }>('GET', `/items?${query}`);
      const shown = flags.mine === true ? items.filter((item) => item.saved_by_this_connection).slice(0, limit) : items;
      if (flags.mine === true && !json) io.err(`Notes this key saved among your ${MAX_LISTED} most recent.\n`);
      if (json) io.out(`${JSON.stringify(shown, null, 2)}\n`);
      else if (shown.length === 0) io.err('No notes.\n');
      else {
        for (const item of shown) {
          const who = item.saved_by ? (item.saved_by_this_connection ? 'this key' : item.saved_by) : item.author_recorded === false ? 'unrecorded' : 'you';
          io.out(`${item.id}  ${item.created_at.slice(0, 16).replace('T', ' ')}  ${(item.project ?? '-').padEnd(14)}  ${who.padEnd(10)}  ${item.title}\n`);
        }
      }
      return 0;
    }
    default:
      throw new NoteError('note needs one of: save, add, show, list', 2);
  }
}
