// `eavesy vault …`: the notes, files and log the user's agents share (docs/vault.md), for an agent or
// script that has a shell and no MCP connection. Uses the same API key as `eavesy note`.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { apiUrl, client, flag, type Flags, folderContext, newRequestId, NoteError, type NoteIo, textFrom } from './notes';

const FILE_MAX_MB = 25;

interface Entry {
  at: string;
  who: string;
  teammate?: string;
  did: string;
  project: string;
  text?: string;
  note?: { id: string; title: string };
  task?: { id: string; title: string };
  earlier_version?: number;
}
interface Vault {
  projects?: { name: string; notes: number; about?: string }[];
  general?: { notes: number };
  project?: string;
  about?: string;
  notes: { id: string; title: string; project: string; excerpt: string; updated_at: string; files?: number; may_belong_to?: string; teammate?: string; only_you?: true }[];
  more_notes?: true;
  tasks?: { id: string; title: string; status: string; holder: string | null }[];
  log: Entry[];
}

const time = (iso: string) => iso.slice(0, 16).replace('T', ' ');
const entryLine = (entry: Entry) =>
  `  ${time(entry.at)}  ${entry.who}${entry.teammate && entry.teammate !== entry.who ? ` (for ${entry.teammate})` : ''} ${entry.did}${entry.note ? ` "${entry.note.title}" (${entry.note.id})` : ''}${entry.task ? ` "${entry.task.title}"` : ''}  [${entry.project}]${entry.earlier_version ? `  earlier text: ${entry.earlier_version}` : ''}\n${entry.text ? `      ${entry.text.trim().replace(/\n/g, '\n      ')}\n` : ''}`;

export async function runVault(args: string[], flags: Flags, io: NoteIo): Promise<number> {
  const [action, ...rest] = args;
  const api = client(io, 'The vault', '`eavesy vault log`');
  const agent = (flag(flags, 'as') ?? io.env.EAVESY_AGENT?.trim() ?? '').slice(0, 60) || 'CLI';
  const print = (value: unknown, text: string) => {
    io.out(flags.json === true ? `${JSON.stringify(value, null, 2)}\n` : text);
    return 0;
  };
  const query = (values: Record<string, string | undefined>) => {
    const params = new URLSearchParams(Object.entries(values).flatMap(([name, value]) => (value ? [[name, value]] : [])));
    return params.size ? `?${params}` : '';
  };
  const log = async (values: Record<string, string | undefined>) => {
    const page = await api<{ entries: Entry[]; next_before?: string }>('GET', `/vault/log${query({ ...values, agent: flag(flags, 'agent'), before: flag(flags, 'before'), limit: flag(flags, 'limit') })}`);
    return print(page, page.entries.length ? `${page.entries.map(entryLine).join('')}${page.next_before ? `\nOlder: --before ${page.next_before}\n` : ''}` : 'Nothing logged.\n');
  };

  switch (action) {
    case 'log':
      return log({ project: rest.join(' ') || flag(flags, 'project') });
    case 'history': {
      const [id, version] = rest;
      if (!id) throw new NoteError('vault history needs a note\'s id.', 2);
      if (!version) return log({ note_id: id });
      const earlier = await api<{ text: string }>('GET', `/vault/log${query({ note_id: id, version })}`);
      return print(earlier, `${earlier.text.trimEnd()}\n`);
    }
    case 'did': {
      const text = await textFrom(rest, io, 'line');
      const project = flag(flags, 'project');
      const context = project || flags['no-context'] === true ? undefined : flag(flags, 'context') ?? folderContext(io.cwd);
      const logged = await api<{ project: string }>('POST', '/vault/log', { agent, text, ...(project ? { project } : {}), ...(context ? { context } : {}), request_id: newRequestId(io) });
      return print(logged, `Logged in ${logged.project}.\n`);
    }
    case 'project': {
      const name = rest.join(' ');
      if (!name) throw new NoteError('vault project needs a name.', 2);
      const made = await api<{ name: string; created: boolean }>('POST', '/projects', { name, ...(flag(flags, 'about') ? { about: flag(flags, 'about') } : {}) });
      const shared = flags.team === true
        ? await api<{ shared_with_team: boolean }>('POST', '/projects/share', { project: made.name }).catch((error: unknown) => {
            if (!(error instanceof NoteError) || !made.created) throw error;
            throw new NoteError(`Made the project "${made.name}", but did not share it. ${error.message}`, error.code);
          })
        : {};
      return print({ ...made, ...shared }, `${made.created ? `Made the project "${made.name}".` : `There already is a project "${made.name}".`}${flags.team === true ? ' Your whole team can work in it.' : ''}\n`);
    }
    case 'attach': {
      const [id, path] = rest;
      if (!id || !path) throw new NoteError('vault attach needs a note\'s id and a file.', 2);
      const full = resolve(io.cwd ?? '.', path);
      const unreadable = (error: Error) => {
        throw new NoteError(`Could not read ${full}: ${error.message}`, 2);
      };
      const { size } = await stat(full).catch(unreadable);
      if (size > FILE_MAX_MB * 1024 * 1024) throw new NoteError(`${full} is over ${FILE_MAX_MB} MB, the most a file can be.`, 2);
      const body = await readFile(full).catch(unreadable);
      if (!body.byteLength) throw new NoteError(`${full} is empty.`, 2);
      const place = await api<{ id: string; name: string; upload_url: string }>('POST', `/notes/${encodeURIComponent(id)}/files`, { name: basename(full), agent });
      // The file goes only to the server the key was for.
      if (new URL(place.upload_url).origin !== new URL(apiUrl(io.env)).origin) throw new NoteError('Eavesy answered with an upload address that is not its own, so nothing was sent.');
      const sent = await (io.fetch ?? fetch)(place.upload_url, { method: 'PUT', body: new Uint8Array(body) });
      if (!sent.ok) throw new NoteError(`The file was not attached: ${((await sent.json().catch(() => null)) as { error?: string } | null)?.error ?? sent.status}`);
      // Stored, whatever the answer reads like: a failure here would have the file sent twice.
      return print((await sent.json().catch(() => null)) ?? { id: place.id, name: place.name, note_id: id, attached: true }, `Attached ${place.name} (${place.id}) to ${id}.\n`);
    }
    case 'fetch': {
      const [id, path] = rest;
      if (!id) throw new NoteError('vault fetch needs a file\'s id: `eavesy note show <note>` lists them.', 2);
      const got = await (io.fetch ?? fetch)(`${apiUrl(io.env)}/files/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${io.env.EAVESY_API_KEY?.trim()}` } });
      if (!got.ok) throw new NoteError(((await got.json().catch(() => null)) as { error?: { message?: string } } | null)?.error?.message ?? `the request failed (${got.status})`);
      // The name came from whoever attached it: only its last part is used, and nothing is overwritten.
      const given = /filename\*=UTF-8''([^;]+)/.exec(got.headers.get('content-disposition') ?? '')?.[1] ?? id;
      let named = id;
      try {
        named = decodeURIComponent(given);
      } catch {
        // A name that can't be read is no reason to lose the file.
      }
      const full = resolve(io.cwd ?? '.', path ?? join('.', named.split(/[\\/]/).pop() || id));
      const bytes = new Uint8Array(await got.arrayBuffer());
      await writeFile(full, bytes, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
        throw new NoteError(error.code === 'EEXIST' ? `${full} is already there. Give another path.` : `Could not write ${full}: ${error.message}`);
      });
      return print({ id, path: full, bytes: bytes.byteLength }, `Saved ${full}\n`);
    }
    default: {
      const project = args.join(' ') || flag(flags, 'project');
      const vault = await api<Vault>('GET', `/vault${query({ project, q: flag(flags, 'query') })}`);
      const sections = [
        vault.projects ? `Projects:\n${vault.projects.map((one) => `  ${one.name} (${one.notes} note${one.notes === 1 ? '' : 's'})${one.about ? `  ${one.about}` : ''}\n`).join('')}  General (${vault.general?.notes ?? 0}, no project yet)\n` : `${vault.project}${vault.about ? `: ${vault.about}` : ''}\n`,
        `Notes:\n${vault.notes.map((note) => `  ${note.id}  ${time(note.updated_at)}  ${note.title}${vault.projects ? `  [${note.project}]` : ''}${note.files ? `  ${note.files} file${note.files === 1 ? '' : 's'}` : ''}${note.teammate ? `  (${note.teammate}'s)` : note.only_you ? '  (only you)' : ''}${note.may_belong_to ? `  (may belong to ${note.may_belong_to})` : ''}\n`).join('') || '  None.\n'}${vault.more_notes ? '  There are more: narrow it with --query.\n' : ''}`,
        ...(vault.tasks?.length ? [`Tasks:\n${vault.tasks.map((task) => `  ${task.id}  ${task.title} (${task.holder ?? task.status})\n`).join('')}`] : []),
        `Log:\n${vault.log.map(entryLine).join('') || '  Nothing yet.\n'}`,
      ];
      return print(vault, sections.join('\n'));
    }
  }
}
