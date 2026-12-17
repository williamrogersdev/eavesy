import { z } from 'zod';
import { officeApps, trayControls, validDraft, validSteps, type ComputerRequest } from '../lib/cloud-computer';
import { sha256Hex } from '../lib/sha256';
import { readJson } from './assistant';
import { researchSource } from './research-sheet';
import type { RateLimitPolicy } from './rate-limit-store';

const input = z.union([
  // Native menu only. These operations are never advertised to the model.
  z.object({ name: z.literal('desktop_tray'), args: z.union([
    z.object({}).strict(),
    z.object({ id: z.string().uuid(), action: z.enum(trayControls) }).strict(),
  ]) }).strict(),
  z.object({ name: z.literal('cloud_research_propose'), args: z.union([
    z.object({ urls: z.array(z.string().max(300)).min(1).max(50) }).strict(),
    z.object({ city: z.string().max(60), state: z.string().length(2),
      category: z.enum(['food', 'materials', 'agriculture', 'pallet']).optional() }).strict(),
  ]) }).strict(),
  z.object({ name: z.literal('cloud_computer_propose'), args: z.object({
    app: z.enum(officeApps), content: z.string().max(60000), steps: z.array(z.string()).min(1).max(24).optional(),
  }).strict() }).strict(),
  z.object({ name: z.enum(['cloud_computer_status', 'cloud_computer_withdraw']),
    args: z.object({ job: z.string().uuid() }).strict() }).strict(),
]);

// Strip everything except progress before responding to the conversation.
const progress = z.object({
  id: z.string().uuid(), state: z.enum(['review','researching','paused','starting','ready','sleeping','failed','withdrawn']),
  kind: z.enum(['writer','calc','impress','pages','pallet','food','materials','agriculture']).optional(),
  saved: z.boolean().optional(), phase: z.enum(['pending','running','paused','stopped','complete','interrupted']).optional(),
  completed: z.number().int().nonnegative().optional(), total: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(), rows: z.number().int().nonnegative().optional(),
});

type Services = {
  actor: (request: Request) => Promise<{ userId: string; deviceId?: string }>;
  admit: (policy: RateLimitPolicy) => Promise<boolean>;
  send: (owner: string, command: ComputerRequest) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
};

export async function assistantComputer(request: Request, services: Services) {
  const reject = (status: number) => new Response(null, { status });
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ') || !authorization.slice(7).trim()) return reject(401);
  const actor = await services.actor(request).catch(() => null);
  if (!actor?.deviceId || !actor.userId) return reject(401);
  const parsed = await readJson(request, input, 128 * 1024);
  if (parsed instanceof Response) return parsed;
  // Bind to this pairing. A reused device name or a different MCP token cannot
  // inspect or withdraw this job. No bearer value goes to the desktop worker.
  const connection = 'assistant-' + await sha256Hex('computer-v1/' + authorization);
  let command: ComputerRequest;
  if (parsed.name === 'desktop_tray') {
    const args = parsed.args;
    command = { op: 'tray', connection, control: 'id' in args ? { action: args.action, id: args.id.toLowerCase() } : undefined };
  } else if (parsed.name === 'cloud_research_propose') {
    try { command = { op: 'plan', connection, source: researchSource(parsed.args) }; }
    catch { return reject(400); }
  } else if (parsed.name === 'cloud_computer_propose') {
    const { app, content, steps } = parsed.args;
    if (!validDraft(app, content) || (steps !== undefined && !validSteps(app, content, steps))) return reject(400);
    command = { op: 'propose', connection, app, content, steps };
  } else {
    command = { op: parsed.name === 'cloud_computer_status' ? 'status' : 'withdraw', connection, id: parsed.args.job.toLowerCase() };
  }
  const owner = actor.userId;
  const policies = command.op === 'tray'
    ? [{ key: 'computer-tray:' + owner + ':' + connection, limit: 800 }]
    : command.op === 'propose' || command.op === 'plan' ? [
    { key: 'computer-agent-propose:' + owner + ':' + connection, limit: 6 },
    { key: 'computer-agents:' + owner, limit: 12 },
  ] : [{ key: 'computer-agent-check:' + owner + ':' + connection, limit: 360 }];
  try {
    for (const policy of policies) {
      if (!await services.admit({ ...policy, windowSec: 3600, failMode: 'closed' })) return reject(429);
    }
    const response = await services.send(owner, command);
    if (!response.ok) return reject([400, 404, 409].includes(response.status) ? response.status : 503);
    if (command.op === 'tray' && !command.control && response.status === 204) return reject(204);
    const { id, ...rest } = progress.parse(await response.json());
    if (command.op === 'tray') {
      if (!rest.kind || (command.control && command.control.id !== id)) return reject(503);
    } else if ('id' in command ? command.id !== id : rest.state !== 'review') return reject(503);
    return Response.json({ job: id, ...rest }, { headers: { 'cache-control': 'private, no-store' } });
  } catch { return reject(503); }
}
