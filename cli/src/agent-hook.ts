// `eavesy agents hook <claude|codex>`: run by Claude Code and Codex when a session starts and before each
// prompt. It checks the agent in and prints the messages waiting for it, which the app adds to what the
// agent reads. So a message arrives even when the app has not loaded Eavesy's own tools yet.
//
// It must never hold a prompt up: without a key, an answer in time or anything to say it prints nothing.
import { hookName, hookOutput, isHookApp, isHookEvent, quoted, repoOf, type Seen } from './agent-hook-text';
import { client, folderContext, type NoteIo } from './notes';

/** How long a prompt may wait for Eavesy, and a session's start. */
const PROMPT_MS = 2_000;
const START_MS = 4_000;
/** For saying what was printed. The apps' own limit on the hook is above both together. */
const READ_MS = 1_000;

export async function runHook(app: string | undefined, io: NoteIo, computer?: string): Promise<number> {
  if (!io.env.EAVESY_API_KEY?.trim() || !isHookApp(app)) return 0;
  try {
    const input = JSON.parse((await io.readStdin?.()) ?? '') as { hook_event_name?: unknown; cwd?: unknown; agent_id?: unknown };
    const event = input.hook_event_name;
    // A subagent's prompt comes from the agent that started it, which has the messages.
    if (!isHookEvent(event) || input.agent_id) return 0;
    let signal = AbortSignal.timeout(event === 'SessionStart' ? START_MS : PROMPT_MS);
    const cwd = typeof input.cwd === 'string' ? input.cwd : io.cwd;
    const folder = folderContext(cwd);
    const workspace = repoOf(await io.gitRemote?.(cwd)) ?? folder;
    const fetcher = io.fetch ?? fetch;
    const send = client({ ...io, fetch: ((url: RequestInfo | URL, init?: RequestInit) => fetcher(url, { ...init, signal })) as typeof fetch });
    const name = hookName(app, folder);
    const me = { agent: name, ...(computer ? { computer } : {}), ...(workspace ? { workspace: workspace.slice(0, 200) } : {}) };
    // Read only once they are printed, so an answer that comes too late loses none.
    const seen = await send<Seen>('POST', '/agents/check-in', { ...me, read_to: 0 });
    const answer = `${quoted(io.self ?? 'eavesy')} agents send --as ${quoted(name)}${computer ? ` --computer ${quoted(computer)}` : ''} --reply-to <number> "<your answer>"`;
    const { out, last } = hookOutput(seen, event, answer);
    if (out) io.out(`${out}\n`);
    signal = AbortSignal.timeout(READ_MS);
    if (last) await send('POST', '/agents/check-in', { ...me, read_to: last });
  } catch {
    // Said nowhere: the hook runs before every prompt, and the app would show or block on it.
  }
  return 0;
}
