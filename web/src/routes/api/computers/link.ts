import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { COMPUTER_ACCESS } from '@/lib/computers';
import { sameNetwork } from '@/lib/http/same-network';
import { resolveActor } from '@/server/auth';
import { answerLink, collectKeys, LINK_TTL_MS, readLink, startLink } from '@/server/computers';
import { pairingOrigin, rememberPairingOrigin } from '@/server/pairing-origin';
import { clientIp, guardBurst, rateLimit } from '@/server/rate-limit';

const start = z.object({
  computer_id: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  platform: z.enum(['macos', 'linux']),
  apps: z.string().max(200).regex(/^[a-z-]+( [a-z-]+)*$/),
});
const secret = z.string().regex(/^cl_[0-9a-f]{64}$/);
const code = z.string().trim().min(8).max(20);
const answer = z.object({ code, access: z.enum([...COMPUTER_ACCESS, 'deny']), name: z.string().max(200).optional() });

/** One `name value` per line: `connect.sh` reads it with nothing but the shell. */
const lines = (entries: [string, string][], status = 200) =>
  new Response(entries.map(([name, value]) => `${name} ${value.replace(/[\r\n]+/g, ' ')}\n`).join(''), { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

/**
 * How a computer asks to connect (server/computers.ts). The script POSTs a form: its details to begin,
 * then its secret until it is answered. The approval page reads the request with GET and answers with PATCH.
 */
export const Route = createFileRoute('/api/computers/link')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const form = Object.fromEntries(new URLSearchParams(await request.text()));
        const asking = 'secret' in form;
        const limited = await rateLimit({ key: `computer-link${asking ? '-wait' : ''}:${clientIp(request)}`, limit: asking ? 90 : 10, windowSec: 60, failMode: 'closed' });
        if (!limited.allowed) return lines([['error', 'Too many tries. Wait a minute and run it again.']], 429);
        if (asking) {
          const parsed = secret.safeParse(form.secret);
          if (!parsed.success) return lines([['error', 'invalid_request']], 400);
          const got = await collectKeys(getDb(), parsed.data);
          if (got.status !== 'done') return lines([['status', got.status]]);
          return lines([['status', 'done'], ['name', got.name], ...(got.email ? [['email', got.email] as [string, string]] : []), ...got.keys.map(({ app, key }): [string, string] => [`key-${app}`, key])]);
        }
        const parsed = start.safeParse(form);
        if (!parsed.success) return lines([['error', 'Eavesy could not read this computer’s details. Get the command again from eavesy.com.']], 400);
        const { computer_id: computerId, name, platform, apps } = parsed.data;
        const link = await startLink(getDb(), { computerId, name, platform, apps: apps.split(' ') });
        await rememberPairingOrigin(link.codeHash, clientIp(request), LINK_TTL_MS / 1000);
        return lines([
          ['code', link.code],
          ['secret', link.secret],
          ['url', `${new URL(request.url).origin}/connect/computer?code=${link.code}`],
        ]);
      },
      GET: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const limited = await guardBurst(actor.userId, 'computer-link');
        if (limited) return limited;
        const parsed = code.safeParse(new URL(request.url).searchParams.get('code'));
        const link = parsed.success ? await readLink(getDb(), actor.userId, parsed.data) : null;
        if (!link) return Response.json({ error: 'expired' }, { status: 404 });
        const { codeHash, ...shown } = link;
        const origin = await pairingOrigin(codeHash);
        const here = clientIp(request);
        return Response.json({ ...shown, sameNetwork: origin && here !== 'unknown' ? sameNetwork(origin, here) : null }, { headers: { 'cache-control': 'private, no-store' } });
      },
      PATCH: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        // JSON only, from this origin: another site can't answer for the user.
        if (request.headers.get('origin') !== new URL(request.url).origin || request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
          return Response.json({ error: 'forbidden' }, { status: 403 });
        }
        const limited = await guardBurst(actor.userId, 'computer-link');
        if (limited) return limited;
        const parsed = answer.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const ok = await answerLink(getDb(), actor.userId, parsed.data.code, parsed.data.access, parsed.data.name);
        return ok ? Response.json({ ok }) : Response.json({ error: 'expired' }, { status: 404 });
      },
    },
  },
});
