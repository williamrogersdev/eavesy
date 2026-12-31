import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Route as TeamRoute } from '../../src/routes/api/team';
import { Route as InvitesRoute } from '../../src/routes/api/team/invites';
import { handler, holdClock, insertUser, resetTables, testEnv } from './support';

const actor = vi.hoisted(() => ({ userId: 'user_ada' }));
const cloudflare = vi.hoisted(() => ({ send: null as null | ((email: Record<string, unknown>) => Promise<unknown>) }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => ({ userId: actor.userId, isAnonymous: false }),
  tryResolveActor: async () => ({ userId: actor.userId, isAnonymous: false }),
}));
vi.mock('../../src/server/cloudflare-context', async () => {
  const { env } = await import('cloudflare:workers');
  const withEmail = Object.create(env as object, {
    RESEND_API_KEY: { value: 're_test' },
    EMAIL_FROM: { value: 'Eavesy <team@example.com>' },
    INVITE_EMAIL: { get: () => (cloudflare.send ? { send: cloudflare.send } : undefined) },
    INVITE_FROM: { value: 'invites@mail.example.com' },
    APP_URL: { value: 'https://app.example.com/' },
  }) as unknown;
  return { getCloudflareContext: () => ({ env: withEmail }) };
});

async function as(who: string, route: { options: unknown }, path: string, body: unknown) {
  actor.userId = who;
  const response = await handler(route, 'POST')({
    request: new Request(`https://test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    params: {},
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetTables('team_invites', 'team_members', 'teams', 'users');
  await insertUser('user_ada');
  await testEnv.DB.prepare("UPDATE users SET email = 'ada@example.com', display_name = 'Ada Lovelace' WHERE id = 'user_ada'").run();
  expect((await as('user_ada', TeamRoute, '/api/team', { name: 'Acme' })).status).toBe(200);
});

afterEach(() => {
  vi.unstubAllGlobals();
  cloudflare.send = null;
});

describe('team invitation emails', () => {
  it('emails the invited address who invited them, to which team, and where to accept', async () => {
    const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json({ id: 'email_1' });
    }));

    const invited = await as('user_ada', InvitesRoute, '/api/team/invites', { email: ' Bo@Example.com ', role: 'admin' });
    expect(invited).toMatchObject({ status: 200, body: { email: 'sent', emailed: true } });
    expect(sent).toHaveLength(1);
    const email = sent[0]!.body;
    expect(email.to).toEqual(['bo@example.com']);
    expect(email.from).toBe('Eavesy <team@example.com>');
    expect(email.subject).toBe('You’re invited to join a team on Eavesy');
    expect(email.text).toContain('Invited by: Ada Lovelace (ada@example.com)');
    expect(email.text).toContain('Team: Acme');
    expect(email.text).toContain('as an admin');
    expect(email.text).toContain('https://app.example.com/app/team');
    expect(sent[0]!.headers.get('idempotency-key')).toMatch(new RegExp(`^team-invite:${String(invited.body.id)}:\\d+$`));
  });

  it('goes through Cloudflare alone when that is set up, and says when it was refused', async () => {
    const resend = vi.fn();
    vi.stubGlobal('fetch', resend);
    const sent: Record<string, unknown>[] = [];
    cloudflare.send = async (email) => sent.push(email);
    const invited = await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'bo@example.com' });
    expect(invited).toMatchObject({ status: 200, body: { email: 'sent' } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: { email: 'invites@mail.example.com' }, to: 'bo@example.com' });
    expect(sent[0]!.text).toContain(`https://app.example.com/app/team?invite=${String(invited.body.id)}`);

    cloudflare.send = async () => { throw Object.assign(new Error('no'), { code: 'E_SENDER_NOT_VERIFIED' }); };
    expect((await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'cy@example.com' })).body.email).toBe('failed');
    // A refusal counts whatever carries its code.
    cloudflare.send = async () => { throw { code: 'E_RECIPIENT_SUPPRESSED' }; };
    expect((await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'eve@example.com' })).body.email).toBe('failed');
    cloudflare.send = async () => { throw new Error('connection lost'); };
    expect((await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'dee@example.com' })).body.email).toBe('unknown');
    expect(resend).not.toHaveBeenCalled();
  });

  it('keeps the invitation and says so when the email is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ name: 'validation_error' }, { status: 422 })));
    const invited = await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'bo@example.com' });
    expect(invited).toMatchObject({ status: 200, body: { email: 'failed', emailed: false } });
    expect(await testEnv.DB.prepare('SELECT count(*) AS n FROM team_invites').first('n')).toBe(1);
  });
});

describe('team invitation email outcomes', () => {
  it('reports an unconfirmed send as unknown, and a thrown error never fails the saved invitation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 503 })));
    expect((await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'bo@example.com' })).body).toMatchObject({ email: 'unknown', emailed: false });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    const invited = await as('user_ada', InvitesRoute, '/api/team/invites', { email: 'cy@example.com' });
    expect(invited).toMatchObject({ status: 200, body: { email: 'unknown' } });
    expect(await testEnv.DB.prepare('SELECT count(*) AS n FROM team_invites').first('n')).toBe(2);
  });
});

describe('team invitation email limits', () => {
  it('stops a burst of invitations before it sends more email', async () => {
    holdClock();
    const fetchMock = vi.fn(async () => Response.json({ id: 'email_1' }));
    vi.stubGlobal('fetch', fetchMock);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await as('user_ada', InvitesRoute, '/api/team/invites', { email: `p${i}@example.com` })).status);
    }
    expect(statuses).toContain(429);
    // Every refused request sent nothing.
    expect(fetchMock).toHaveBeenCalledTimes(statuses.filter((status) => status === 200).length);
  });
});
