import { applyD1Migrations } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema';
import { Route as LibraryRoute } from '../../src/routes/api/assistant/library';
import {
  extractFocusedExcerpts,
  runLibraryAction,
  searchLibrary,
  tokenizeQuery,
  type AssistantLibraryEnv,
} from '../../src/server/assistant-library';
import { handler, insertDeviceActor, insertUser, resetTables, testEnv } from './support';

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

const OWNER = 'user_lib_owner';
const TEAMMATE = 'user_lib_teammate';
const STRANGER = 'user_lib_stranger';
const TEAM = 'team_lib';
const JOINED = Date.UTC(2026, 11, 1, 12, 0, 0);
const YESTERDAY = Date.UTC(2026, 11, 3, 16, 0, 0);
const OLDER = Date.UTC(2026, 10, 20, 10, 0, 0);

let ownerToken = '';

const callAs = (token: string, body: unknown) =>
  handler(LibraryRoute, 'POST')({
    request: new Request('https://test/api/assistant/library', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params: {},
  });

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetTables(
    'embeddings',
    'meeting_attachments',
    'user_notes',
    'transcript_segments',
    'summaries',
    'captures',
    'dictations',
    'meetings',
    'folders',
    'team_invites',
    'team_members',
    'teams',
    'device_tokens',
    'devices',
    'rate_limits',
    'users',
  );
  actor.userId = null;
  ownerToken = await insertDeviceActor(OWNER, 'dev_lib_owner');
  await insertUser(TEAMMATE);
  await insertUser(STRANGER);
  await testEnv.DB.prepare("UPDATE users SET display_name = 'Alex Rivera' WHERE id = ?").bind(TEAMMATE).run();

  await testEnv.DB.batch([
    testEnv.DB.prepare("INSERT INTO teams (id, name, created_by, created_at, updated_at) VALUES (?, 'Core Team', ?, ?, ?)").bind(TEAM, OWNER, JOINED - 10_000, JOINED - 10_000),
    testEnv.DB.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").bind(TEAM, OWNER, JOINED - 10_000),
    testEnv.DB.prepare("INSERT INTO team_members (team_id, user_id, role, created_at, shares_recordings) VALUES (?, ?, 'member', ?, 1)").bind(TEAM, TEAMMATE, JOINED),
    testEnv.DB.prepare("INSERT INTO folders (id, user_id, name, about, team_id, created_at, updated_at) VALUES ('proj_web', ?, 'Repackify Web', 'Marketing site and leads funnel', ?, ?, ?)").bind(OWNER, TEAM, JOINED, JOINED),
  ]);

  // Owner's meeting yesterday about leads page & platform rebuild
  await testEnv.DB.prepare(
    `INSERT INTO meetings (id, user_id, title, description, started_at, duration_sec, source, language, folder_id, status, speaker_names_json, created_at, updated_at)
     VALUES ('meet_leads', ?, 'Weekly Platform Sync', 'Discussed leads page redesign and platform rebuild milestones.', ?, 1800, 'desktop', 'en', 'proj_web', 'complete', ?, ?, ?)`,
  ).bind(OWNER, YESTERDAY, JSON.stringify({ you: 'William', them: 'Sam' }), YESTERDAY, YESTERDAY).run();

  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `INSERT INTO summaries (id, meeting_id, tldr, decisions_json, action_items_json, follow_ups_json, open_questions_json, topics_json, mentions_json, generated_by_model, generated_at)
       VALUES ('sum_leads', 'meet_leads', 'Aligned on shipping the leads page V2 before the platform rebuild cutover.', ?, ?, '[]', '[]', ?, '[]', 'claude-sonnet-5-5', ?)`,
    ).bind(
      JSON.stringify([{ text: 'Ship leads page filters first' }]),
      JSON.stringify([
        { text: 'Deploy leads page staging preview', owner: 'Sam', due: 'Friday', completed: false },
        { text: 'Audit legacy CRM webhooks', owner: 'William', due: null, completed: true },
      ]),
      JSON.stringify(['leads page', 'platform rebuild']),
      YESTERDAY,
    ),
    testEnv.DB.prepare("INSERT INTO user_notes (meeting_id, content_md, updated_at) VALUES ('meet_leads', 'Check conversion drop on mobile leads form', ?)").bind(YESTERDAY),
    testEnv.DB.prepare(
      `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES
       ('seg_1', 'meet_leads', 1000, 4000, 'you', 'Let us review the leads page layout first.'),
       ('seg_2', 'meet_leads', 5000, 9000, 'them', 'The platform rebuild needs a clean API contract for inbound leads.')`,
    ),
    testEnv.DB.prepare(
      `INSERT INTO meeting_attachments (id, meeting_id, user_id, kind, client_name, offset_ms, r2_key, content_type, bytes, caption, captioned_at, created_at)
       VALUES ('att_1', 'meet_leads', ?, 'snapshot', 'snap-1', 5000, 'users/x/snap.jpg', 'image/jpeg', 100, 'Figma mockup of the leads page table', ?, ?)`,
    ).bind(OWNER, YESTERDAY, YESTERDAY),
  ]);

  // Teammate's post-join meeting yesterday with private notes (must NOT leak)
  await testEnv.DB.prepare(
    `INSERT INTO meetings (id, user_id, title, description, started_at, duration_sec, source, language, status, created_at, updated_at)
     VALUES ('meet_team_after', ?, 'Sales & Leads Handoff', 'Team discussion on leads routing.', ?, 900, 'desktop', 'en', 'complete', ?, ?)`,
  ).bind(TEAMMATE, YESTERDAY + 3_600_000, YESTERDAY, YESTERDAY).run();
  await testEnv.DB.batch([
    testEnv.DB.prepare("INSERT INTO user_notes (meeting_id, content_md, updated_at) VALUES ('meet_team_after', 'SECRET_TEAMMATE_PRIVATE_NOTE', ?)").bind(YESTERDAY),
    testEnv.DB.prepare("INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES ('seg_team_1', 'meet_team_after', 1000, 3000, 'you', 'Routing leads to the new queue.')"),
  ]);

  // Teammate's pre-join meeting (must NOT be visible to OWNER)
  await testEnv.DB.prepare(
    `INSERT INTO meetings (id, user_id, title, description, started_at, duration_sec, source, language, status, created_at, updated_at)
     VALUES ('meet_team_before', ?, 'Pre-Join Leads Chat', 'Should remain private.', ?, 600, 'desktop', 'en', 'complete', ?, ?)`,
  ).bind(TEAMMATE, JOINED - 60_000, JOINED - 60_000, JOINED - 60_000).run();

  // Older meeting, dictation, and note capture
  await testEnv.DB.prepare(
    `INSERT INTO meetings (id, user_id, title, description, started_at, duration_sec, source, language, status, created_at, updated_at)
     VALUES ('meet_old', ?, 'Q3 Kickoff', 'Quarterly goals', ?, 1200, 'desktop', 'en', 'complete', ?, ?)`,
  ).bind(OWNER, OLDER, OLDER, OLDER).run();
  await testEnv.DB.prepare(
    `INSERT INTO dictations (id, user_id, title, transcript, cleaned_text, duration_sec, created_at)
     VALUES ('dict_1', ?, 'Quick Leads Idea', 'add validation to leads page form', 'Add validation to the leads page form.', 12, ?)`,
  ).bind(OWNER, YESTERDAY + 1000).run();
  await testEnv.DB.prepare(
    `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, folder_id, created_at, updated_at)
     VALUES ('cap_1', ?, 'note', 'note', 'desktop', 'Platform Rebuild Checklist', 'users/x/note.md', 'text/markdown', 42, 'Check DNS cutover before platform rebuild launch.', 'complete', 'proj_web', ?, ?)`,
  ).bind(OWNER, YESTERDAY + 2000, YESTERDAY + 2000).run();
});

describe('assistant-library', () => {
  it('tokenizes conversational prompts cleanly without stop words', () => {
    expect(tokenizeQuery('can u give a summary of the convos we had yesterday about the leads page and platform rebuild with team')).toEqual([
      'leads',
      'page',
      'platform',
      'rebuild',
    ]);
  });

  it('extracts focused transcript excerpts around matching lines', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `[00:${String(i).padStart(2, '0')}] Line ${i}: routine chatter`);
    lines[18] = '[00:18] Sam: The leads page redesign blocks the platform rebuild.';
    const focused = extractFocusedExcerpts(lines.join('\n'), 'leads page rebuild', 400);
    expect(focused.queryMatched).toBe(true);
    expect(focused.text).toContain('The leads page redesign blocks the platform rebuild.');
    expect(focused.truncated).toBe(true);
  });

  it('searches across meetings (summaries, notes, transcripts), teammate post-join recordings, dictations, and notes', async () => {
    const db = drizzle(testEnv.DB, { schema });
    const res = await searchLibrary(db, { DB: testEnv.DB }, OWNER, {
      query: 'leads page platform rebuild',
      since: '2026-12-03',
      until: '2026-12-03',
      include_team: true,
      limit: 10,
    });
    const ids = res.items.map((item) => item.id);
    expect(ids).toContain('meet_leads');
    expect(ids).toContain('meet_team_after');
    expect(ids).toContain('dict_1');
    expect(ids).toContain('cap_1');
    expect(ids).not.toContain('meet_team_before');
    expect(ids).not.toContain('meet_old');

    const teamHit = res.items.find((item) => item.id === 'meet_team_after');
    expect(teamHit?.recorded_by).toBe('Alex Rivera');

    // Teammate's private user_notes never match or leak to owner
    const privateSearch = await searchLibrary(db, { DB: testEnv.DB }, OWNER, {
      query: 'SECRET_TEAMMATE_PRIVATE_NOTE',
      include_team: true,
      limit: 10,
    });
    expect(privateSearch.items).toHaveLength(0);
  });

  it('fuses Vectorize semantic hits with lexical hits when AI + VECTORIZE are present', async () => {
    const db = drizzle(testEnv.DB, { schema });
    await testEnv.DB.prepare(
      `INSERT INTO embeddings (id, user_id, source_type, source_id, chunk_idx, content_excerpt, created_at)
       VALUES ('meet_old__0', ?, 'meeting', 'meet_old', 0, 'Discussed revenue targets and hiring plan.', ?)`,
    ).bind(OWNER, OLDER).run();

    const env: AssistantLibraryEnv = {
      DB: testEnv.DB,
      AI: { run: async () => ({ data: [new Array(1024).fill(0.2)] }) },
      VECTORIZE: {
        query: async () => ({
          count: 1,
          matches: [{ id: 'meet_old__0', score: 0.91, metadata: { userId: OWNER, sourceType: 'meeting', sourceId: 'meet_old' } }],
        }),
      },
    };
    const res = await searchLibrary(db, env, OWNER, {
      query: 'revenue hiring plan',
      include_team: true,
      limit: 10,
    });
    expect(res.items.map((i) => i.id)).toContain('meet_old');
    expect(res.items.find((i) => i.id === 'meet_old')?.matched_in).toContain('semantic');
  });

  it('reads meeting details, teammate recordings without private notes, action items, and projects over /api/assistant/library', async () => {
    const post = handler(LibraryRoute, 'POST');
    // Get own meeting with focused query
    const ownGet = await callAs(ownerToken, { action: 'get', id: 'meet_leads', query: 'API contract' });
    expect(ownGet.status).toBe(200);
    const ownJson = (await ownGet.json()) as { data: { notes: string | null; attachments: { caption: string }[]; transcript: string; summary: { tldr: string } } };
    expect(ownJson.data.summary.tldr).toContain('leads page V2');
    expect(ownJson.data.notes).toContain('mobile leads form');
    expect(ownJson.data.attachments[0]?.caption).toContain('Figma mockup');
    expect(ownJson.data.transcript).toContain('clean API contract');

    // Get teammate post-join meeting: succeeds with recorded_by and WITHOUT private notes
    const teamGet = await callAs(ownerToken, { action: 'get', id: 'meet_team_after' });
    expect(teamGet.status).toBe(200);
    const teamJson = (await teamGet.json()) as { data: { recorded_by?: string; notes: string | null } };
    expect(teamJson.data.recorded_by).toBe('Alex Rivera');
    expect(teamJson.data.notes).toBeNull();

    // Teammate pre-join meeting: 404
    const preJoin = await callAs(ownerToken, { action: 'get', id: 'meet_team_before' });
    expect(preJoin.status).toBe(404);

    // Stranger cannot read owner's meeting via Clerk auth either
    actor.userId = STRANGER;
    const strangerGet = await post({
      request: new Request('https://test/api/assistant/library', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'get', id: 'meet_leads' }),
      }),
      params: {},
    });
    expect(strangerGet.status).toBe(404);

    // Action items & projects
    const actionsRes = await callAs(ownerToken, { action: 'action_items', status: 'open', owner: 'Sam' });
    expect(actionsRes.status).toBe(200);
    const actionsJson = (await actionsRes.json()) as { data: { items: { text: string }[] } };
    expect(actionsJson.data.items.map((i) => i.text)).toEqual(['Deploy leads page staging preview']);

    const projRes = await callAs(ownerToken, { action: 'projects' });
    expect(projRes.status).toBe(200);
    const projJson = (await projRes.json()) as { data: { projects: { name: string }[]; team: { name: string } | null } };
    expect(projJson.data.projects.map((p) => p.name)).toContain('Repackify Web');
    expect(projJson.data.team?.name).toBe('Core Team');

    // Invalid time range returns 400
    const badRange = await callAs(ownerToken, { action: 'list', since: '2026-12-05', until: '2026-12-01' });
    expect(badRange.status).toBe(400);

    // Direct runLibraryAction helper works for action=list
    const db = drizzle(testEnv.DB, { schema });
    const listRes = await runLibraryAction(db, { DB: testEnv.DB }, OWNER, { action: 'list', since: '2026-12-03', include_team: true, limit: 15 });
    expect(listRes.summary).toContain('4 recordings');
  });

  it('keeps one running note per title and project in the vault, and says who wrote it', async () => {
    type Kept = { summary: string; data: { id: string; project: string; added_to_existing: boolean } };
    const keep = async (body: Record<string, unknown>) => (await (await callAs(ownerToken, { action: 'keep_note', ...body })).json()) as Kept;
    const first = await keep({ title: 'Leads audit', text: 'The form drops phones.', project: 'repackify web' });
    expect(first.data).toMatchObject({ project: 'Repackify Web', added_to_existing: false });
    const second = await keep({ title: 'leads audit', text: 'Fixed the form.', project: 'Repackify Web' });
    expect(second.data).toMatchObject({ id: first.data.id, added_to_existing: true });
    const elsewhere = await keep({ title: 'Leads audit', text: 'Not sure where this goes.' });
    expect(elsewhere.data).toMatchObject({ project: 'General', added_to_existing: false });

    const read = (await (await callAs(ownerToken, { action: 'get', id: first.data.id })).json()) as { data: { text: string } };
    expect(read.data.text).toBe('The form drops phones.\n\nFixed the form.\n');
    const opened = (await (await callAs(ownerToken, { action: 'open_vault', project: 'Repackify Web' })).json()) as { data: { notes: { id: string; saved_by: string }[]; log: { who: string; did: string }[] } };
    expect(opened.data.notes.find((note) => note.id === first.data.id)?.saved_by).toBe('Eavesy');
    expect(opened.data.log.filter((entry) => entry.who === 'Eavesy')).toHaveLength(2);
    expect((await callAs(ownerToken, { action: 'keep_note', title: 'a', text: 'b', project: 'Nope' })).status).toBe(400);
  });

  it('never writes into a note the user wrote', async () => {
    await testEnv.DB.prepare("INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, note_author, created_at, updated_at) VALUES ('cap_mine', ?, 'note', 'note', 'web', 'Ideas', 'k/mine.md', 'text/markdown', 5, 'Mine.', 'complete', 'person', ?, ?)").bind(OWNER, YESTERDAY, YESTERDAY).run();
    const kept = (await (await callAs(ownerToken, { action: 'keep_note', title: 'Ideas', text: 'From Eavesy.' })).json()) as { data: { id: string } };
    expect(kept.data.id).not.toBe('cap_mine');
  });
});
