// `eavesy agents …`: the check-in and messages the user's agents share (docs/shared-tasks.md), for an
// agent or script that has a shell and no MCP connection. Uses the same API key as `eavesy note`.
import { runHook } from './agent-hook';
import { client, flag, type Flags, folderContext, newRequestId, NoteError, type NoteIo, textFrom } from './notes';

/** The API's own limits on a name and a computer. */
const NAME_MAX = 60;
const COMPUTER_MAX = 30;

interface Message {
  id: number;
  from: string;
  /** Whose words these are, when not the user's own side: someone else in a shared project. */
  teammate?: string;
  at: string;
  text: string;
}

interface CheckIn {
  you: string;
  account?: string | null;
  project?: string | null;
  shared_project?: string;
  messages: Message[];
  more_messages?: true;
  agents?: { agent: string; teammate?: string; doing: string | null; project: string | null; workspace: string | null; active: boolean; last_seen: string }[];
  connected_not_checked_in?: { connection: string }[];
  tasks?: { id: string; title: string; status: string; holder: string | null }[];
  notes?: { id: string; title: string }[];
}

interface Sent {
  id: number;
  reaches: { agent: string; active: boolean }[];
  note: string;
}

const by = (name: string, teammate?: string) => (teammate && teammate !== name ? `${name} (${teammate})` : name);
const time = (iso: string) => iso.slice(0, 16).replace('T', ' ');

function whole(flags: Flags, name: string): number | undefined {
  const raw = flag(flags, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new NoteError(`--${name} must be a whole number`, 2);
  return Number(raw);
}

export async function runAgents(args: string[], flags: Flags, io: NoteIo): Promise<number> {
  const [action, ...rest] = args;
  const computer = (flag(flags, 'computer') ?? io.hostname?.replace(/\.(local|lan|home)$/i, ''))?.slice(0, COMPUTER_MAX);
  const base = flag(flags, 'as') ?? io.env.EAVESY_AGENT?.trim() ?? '';
  const name = (base || 'CLI').slice(0, NAME_MAX);
  const json = flags.json === true;
  const api = () => client(io, 'Working with your other agents', '`eavesy agents check-in`');
  // Both commands check in first, so a message is sent, and answered, under the one full name.
  const checkIn = (send: ReturnType<typeof api>, waitSec?: number) => {
    const workspace = folderContext(io.cwd)?.slice(0, 200);
    return send<CheckIn>('POST', '/agents/check-in', {
      agent: name,
      ...(computer ? { computer } : {}),
      ...(workspace ? { workspace } : {}),
      ...(flag(flags, 'doing') ? { doing: flag(flags, 'doing') } : {}),
      ...(flag(flags, 'project') ? { project: flag(flags, 'project') } : {}),
      ...(waitSec ? { wait_sec: waitSec } : {}),
    });
  };
  const inbox = (messages: Message[]) => messages.map((message) => `[${message.id}] ${by(message.from, message.teammate)}, ${time(message.at)}\n${message.text.trimEnd()}\n`).join('\n');

  switch (action) {
    case 'hook':
      return runHook(rest[0], io, computer);
    case 'check-in': {
      const seen = await checkIn(api(), whole(flags, 'wait'));
      if (json) {
        io.out(`${JSON.stringify(seen, null, 2)}\n`);
        return 0;
      }
      io.out(`You are "${seen.you}"${seen.account ? ` on ${seen.account}` : ''}${seen.project ? `, in ${seen.project}` : ''}.\n${seen.shared_project ? `${seen.shared_project}\n` : ''}\n`);
      io.out(seen.messages.length ? `Messages:\n${inbox(seen.messages)}${seen.more_messages ? 'More are waiting: check in again.\n' : ''}` : 'No new messages.\n');
      if (seen.agents) {
        io.out(`\nAgents:\n${seen.agents.map((one) => `  ${by(one.agent, one.teammate)}  ${one.active ? 'at work' : `last seen ${time(one.last_seen)}`}  ${[one.doing, one.project ?? one.workspace].filter(Boolean).join(' · ')}\n`).join('') || '  No other agent has checked in today.\n'}`);
      }
      if (seen.connected_not_checked_in?.length) io.out(`Connected, but not checked in: ${seen.connected_not_checked_in.map((one) => one.connection).join(', ')}\n`);
      if (seen.tasks?.length) io.out(`\nTasks:\n${seen.tasks.map((task) => `  ${task.id}  ${task.title} (${task.holder ?? task.status})\n`).join('')}`);
      if (seen.notes?.length) io.out(`\nNotes:\n${seen.notes.map((note) => `  ${note.id}  ${note.title}\n`).join('')}`);
      return 0;
    }
    case 'send': {
      const text = await textFrom(rest, io, 'message');
      const replyTo = whole(flags, 'reply-to');
      const send = api();
      const seen = await checkIn(send);
      const sent = await send<Sent>('POST', '/agents/messages', {
        agent: seen.you,
        text,
        request_id: newRequestId(io),
        ...(flag(flags, 'to') ? { to: flag(flags, 'to') } : {}),
        ...(replyTo === undefined ? {} : { reply_to: replyTo }),
      }).catch((error: unknown) => {
        // Checking in marked these read, so they are shown even when the message did not go out.
        if (seen.messages.length) io.err(`Messages for you:\n${inbox(seen.messages)}\n`);
        throw error;
      });
      if (json) io.out(`${JSON.stringify({ ...sent, messages: seen.messages }, null, 2)}\n`);
      else {
        if (sent.reaches.length) io.out(`Sent to ${sent.reaches.map((one) => `${one.agent}${one.active ? '' : ' (not active now)'}`).join(', ')}.\n`);
        else io.err(`${sent.note}\n`);
        if (seen.messages.length) io.out(`\nMessages for you:\n${inbox(seen.messages)}`);
      }
      return 0;
    }
    default:
      throw new NoteError('agents needs one of: check-in, send, hook', 2);
  }
}
