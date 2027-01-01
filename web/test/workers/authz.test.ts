/// <reference types="vite/client" />
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handlersOf,
  insertDeviceActor,
  insertMeeting,
  insertUser,
  requestBody,
  resetTables,
  row,
  testEnv,
  type RouteHandler,
} from './support';

/**
 * Authorization coverage for every API route, generated from the route files.
 *
 * Each handler gets two checks where they apply:
 * - with no credentials it answers 401 (or its documented equivalent) before
 *   reading the body, so a malformed request can't tell it apart from a valid one;
 * - signed in as another user, it can't read, change, or list the owner's data.
 *
 * A route file or method missing from POLICIES fails the suite, so a new
 * route can't ship without deciding who may call it.
 */

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

// Owners' calls get through to the model; answer locally instead of calling out.
vi.mock('../../src/lib/ai/translate', () => ({
  translateLines: async ({ lines }: { lines: { id: string; text: string }[] }) => new Map(lines.map(line => [line.id, `Translated: ${line.text}`])),
}));
vi.mock('../../src/lib/ai/chat-meeting', () => ({ chatWithMeeting: async () => 'Stub reply' }));
vi.mock('../../src/lib/ai/merge-prompt-feedback', () => ({ mergeFeedback: async () => ({ body: 'Stub rewrite', summary: 'Stub' }) }));
vi.mock('../../src/lib/ai/summarize', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  summarizeMeeting: async () => ({
    title: 'Stub',
    description: '',
    tldr: 'Stub',
    decisions: [],
    actionItems: [],
    followUps: [],
    openQuestions: [],
    topics: [],
    mentions: [],
  }),
}));

const routeModules = import.meta.glob<{ Route: { options: unknown } }>('../../src/routes/api/**/*.ts', { eager: true });

const OWNER = 'user_owner';
const OTHER = 'user_other';
const MEETING = 'meet_owner';
const RECORDING = 'meet_owner_recording';
const LINE = 'line_owner';
const CAPTURE = 'cap_owner';
const TEMPLATE = 'tpl_owner';
const PROJECT = 'proj_owner';
const MCP_TOKEN = 'mcp_owner';
const CALENDAR = 'cal_owner';
const EVENT = 'evt_owner';
const DICTATION = 'dict_owner';
const DROP = 'drp_owner';
const BOT = 'bot_owner';
const PROMPT = 'prm_owner';
const WEBHOOK = 'whk_owner';
const FEEDBACK = 'afb_owner';
const TEAM = 'team_owner';
const TEAMMATE = 'user_teammate';
const TEAM_INVITE = 'tinv_owner';
const AUDIO_KEY = `users/${OWNER}/meetings/${MEETING}/audio.m4a`;

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface Call {
  path: string;
  params?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
}

/** What another signed-in user sees when they aim at the owner's data. */
type CrossUser =
  | { call: Call; status: number }
  | { call: Call; unchanged: () => Promise<unknown> }
  | { call: Call; excludes: string[] };

type Policy =
  | { public: string }
  | { unauthenticated: { status: number; call?: Call }; crossUser?: CrossUser; scopedToCaller?: string };

const json = (body: unknown) => body;
const meetingCall = (suffix = '', body?: unknown): Call => ({
  path: `/api/meetings/${MEETING}${suffix}`,
  params: { id: MEETING },
  body,
});

const SIGNED_IN = { status: 401 };

const POLICIES: Record<string, Partial<Record<Method, Policy>>> = {
  '/api/assistant/computer': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Only paired devices can propose cloud work for their own account. Progress and withdrawal require the same pairing. Only the signed-in owner can start the work.' } },
  '/api/assistant/consolidate': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Merges only the caller-submitted notes for the authenticated paired-device quota; reads and stores no user data' } },
  '/api/assistant/brief': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Summarizes only the caller-submitted conversation for the authenticated paired-device quota; reads and stores no user data' } },
  '/api/assistant/check': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Compares only the caller-submitted request and action for the authenticated paired-device quota; reads and stores no user data' } },
  '/api/assistant/library': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: '/api/assistant/library', body: json({ action: 'list' }) }, excludes: [MEETING, DICTATION, CAPTURE] },
    },
  },
  '/api/assistant/turn': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Runs model steps over the caller-submitted conversation and, for older clients, reads only the authenticated caller’s own or team-readable library for the authenticated paired-device quota' } },
  '/api/agents/reply-suggestion': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Summarizes only the caller-submitted agent message for the authenticated browser or paired-device quota; reads and stores no user data' } },
  '/api/agents/inbox': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Paired devices only; hands the calling device only its own user’s agent messages (agent-inbox tests cover other users and other Macs)' } },
  '/api/agents/inbox/$id': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Paired devices only; answers an ask only when it belongs to the caller’s user and was shown on the calling device' } },
  '/api/agents/mac': Object.fromEntries(['POST', 'DELETE'].map(method => [method, {
    unauthenticated: SIGNED_IN,
    scopedToCaller: 'Paired devices only; turns cloud access on or off for the calling device and hands it only its own user’s requests (mac-requests tests cover other users and other Macs)',
  }])),
  '/api/agents/mac/$id': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Paired devices only; finishes a request only when it belongs to the caller’s user and was taken by the calling device (mac-requests tests)' } },
  '/api/translation': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Translates only the caller-submitted text or bounded audio, using the authenticated browser or paired-device quota; reads and stores no recording data' } },
  '/api/dictionary': Object.fromEntries(['GET', 'POST', 'PUT', 'DELETE'].map(method => [method, {
    unauthenticated: SIGNED_IN,
    scopedToCaller: 'Dictionary ownership comes from authenticated browser or paired device identity; feedback service tests verify stale text, cross-owner reads and writes, and forgetting',
  }])),
  '/api/snippets': Object.fromEntries(['GET', 'PUT', 'DELETE'].map(method => [method, {
    unauthenticated: SIGNED_IN,
    scopedToCaller: 'Snippet ownership comes from authenticated browser or paired device identity; snippets service tests verify reads, edits and removals stay within the caller’s account',
  }])),
  '/api/imports/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/imports/' }, excludes: [MEETING] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Creates a recording only for the authenticated owner; service tests cover deduplication and isolation' },
  },
  '/api/imports/$': Object.fromEntries(['GET', 'PUT', 'POST', 'DELETE'].map(method => [method, {
    unauthenticated: SIGNED_IN, scopedToCaller: 'Import service checks meeting and import ownership before any read or mutation; service tests exercise all methods across owners',
  }])),
  '/api/meeting-bots/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/meeting-bots/' }, excludes: [BOT] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Creates a notetaker only for the authenticated owner; the bot id never comes from the caller' },
  },
  '/api/meeting-bots/$id': {
    DELETE: { unauthenticated: SIGNED_IN, crossUser: { call: { path: `/api/meeting-bots/${BOT}`, params: { id: BOT } }, status: 404 } },
  },
  '/api/share/$slug': { GET: { public: 'Read-only notes behind an unguessable share link the owner chose to send; expires with share_expires_at and exposes no transcript' } },
  '/api/email/recaps-off': { POST: { public: 'One-click recap opt-out from an email link; authenticated by the account’s secret off token and can only turn that account’s recaps off' } },
  '/api/meetings/$id/share-notes': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/share-notes'), status: 404 } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Emails only the caller’s own meeting notes (needs email configured, which this fixture lacks); share-notes tests cover another user’s meeting answering 404' },
  },
  '/api/webhooks/resend': { POST: { public: 'Resend email delivery webhook, authenticated by its Svix signature rather than a session; it only moves delivery rows forward' } },
  '/api/library/ask': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Retrieval and post-inference hydration check current owner and deletion; library-memory tests cover cross-owner evidence' } },
  '/api/library/reindex': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Only the authenticated owner completed meetings can be queued' } },
  '/api/account/': {
    DELETE: { unauthenticated: SIGNED_IN, scopedToCaller: 'deletes only the caller’s account' },
  },
  '/api/account/export': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'exports only the caller’s data' },
  },
  '/api/audio/$': {
    GET: {
      unauthenticated: { status: 401, call: { path: `/api/audio/${AUDIO_KEY}`, params: { _splat: AUDIO_KEY } } },
      crossUser: { call: { path: `/api/audio/${AUDIO_KEY}`, params: { _splat: AUDIO_KEY } }, status: 403 },
    },
  },
  '/api/authcheck': { GET: { public: 'Sign-in diagnostic: reports only whether the caller’s own session is valid' } },
  '/api/captures': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/captures' }, excludes: [CAPTURE] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a capture owned by the caller' },
  },
  '/api/captures/$id/audio': {
    POST: {
      unauthenticated: SIGNED_IN,
      scopedToCaller: 'Transcribes only into a video capture the caller owns (404 otherwise); web-app-fixes tests cover both owners',
    },
  },
  '/api/captures/$id': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/captures/${CAPTURE}`, params: { id: CAPTURE } }, status: 404 },
    },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/captures/${CAPTURE}`, params: { id: CAPTURE }, body: json({ title: 'Mine now' }) }, status: 404 },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/captures/${CAPTURE}`, params: { id: CAPTURE } }, status: 404 },
    },
  },
  '/api/drops': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/drops' }, excludes: [DROP] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a drop owned by the caller' },
  },
  '/api/drops/$id': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/drops/${DROP}`, params: { id: DROP } }, status: 404 },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/drops/${DROP}`, params: { id: DROP } }, status: 404 },
    },
  },
  '/api/drops/ticket': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'mints a live-sync ticket for the caller’s own hub' },
  },
  '/api/drops/upload': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'uploads a drop owned by the caller' },
  },
  '/api/calendar-connections': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/calendar-connections' }, excludes: [CALENDAR] } },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/calendar-connections', body: json({ id: CALENDAR }) },
        unchanged: () => row('SELECT id FROM calendar_connections WHERE id = ?', CALENDAR),
      },
    },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/calendar-connections', body: json({ id: CALENDAR, calendars: [{ id: 'team@group.calendar.google.com', selected: true }] }) },
        unchanged: () => row('SELECT calendars_json, last_attempt_at FROM calendar_connections WHERE id = ?', CALENDAR),
      },
    },
  },
  '/api/calendar-events': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/calendar-events' }, excludes: [EVENT] } },
  },
  '/api/calendar-events/$id': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/calendar-events/${EVENT}`, params: { id: EVENT }, body: json({ recordChoice: 'skip' }) },
        unchanged: () => row('SELECT record_choice FROM calendar_events WHERE id = ?', EVENT),
      },
    },
  },
  '/api/connections/google': {
    GET: { unauthenticated: { status: 302 }, scopedToCaller: 'starts Google OAuth for the caller' },
  },
  '/api/connections/google/callback': {
    GET: { unauthenticated: { status: 302 }, scopedToCaller: 'stores the calendar on the caller' },
  },
  '/api/connections/openrouter': {
    GET: { unauthenticated: { status: 302 }, scopedToCaller: 'starts OAuth for the caller' },
    DELETE: { unauthenticated: SIGNED_IN, scopedToCaller: 'disconnects only the caller' },
  },
  '/api/connections/openrouter/callback': {
    GET: { unauthenticated: { status: 302 }, scopedToCaller: 'stores the key on the caller' },
  },
  '/api/computers/': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Lists only the caller’s computers' },
    DELETE: { unauthenticated: SIGNED_IN, scopedToCaller: 'Disconnects only the caller’s computer, or the one whose own key is presented; computers tests cover another user’s' },
  },
  '/api/computers/link': {
    POST: { public: 'Called by a computer that is not connected yet; issues a short-lived code, then keys to the holder of its secret once a signed-in person allows it. Rate limited per IP' },
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Shows a request the caller holds the code of; once answered, only to the person who answered (computers tests)' },
    PATCH: { unauthenticated: SIGNED_IN, scopedToCaller: 'Connects a computer to the caller; an answered request can’t be answered again (computers tests)' },
  },
  '/api/contact': { POST: { public: 'Public contact form, rate limited per IP' } },
  '/api/devices/captures/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/devices/captures' }, excludes: [CAPTURE] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'uploads a capture owned by the calling device’s user' },
    PUT: {
      unauthenticated: SIGNED_IN,
      scopedToCaller: 'replaces a note found by the calling device’s user and its x-client-capture-id; replaceNote is also scoped to that user (repo tests cover another user)',
    },
  },
  '/api/devices/captures/$id': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/devices/captures/${CAPTURE}`, params: { id: CAPTURE } }, status: 404 },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/devices/captures/${CAPTURE}`, params: { id: CAPTURE } }, status: 404 },
    },
  },
  '/api/devices/captures/$id/text': {
    PUT: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/devices/captures/${CAPTURE}/text`, params: { id: CAPTURE }, body: new TextEncoder().encode('Read from the picture'), headers: { 'content-type': 'text/plain' } }, status: 404 },
    },
  },
  '/api/devices/captures/$id/thumb': {
    PUT: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/devices/captures/${CAPTURE}/thumb`, params: { id: CAPTURE }, body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), headers: { 'content-type': 'image/jpeg' } }, status: 404 },
    },
  },
  '/api/devices/sessions/$id': {
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/devices/sessions/${MEETING}`, params: { id: MEETING } }, status: 404 },
    },
  },
  '/api/devices/sessions/$id/audio': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/devices/sessions/${MEETING}/audio`, params: { id: MEETING } }, status: 404 },
    },
  },
  '/api/devices/changes': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/devices/changes' }, excludes: [CAPTURE, MEETING] } },
  },
  '/api/devices/captures/context': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'uploads a screen context capture owned by the calling device’s user' },
  },
  '/api/devices/live': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'mints a live-sync ticket for the calling device’s own user’s hub' },
  },
  '/api/devices/me': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'describes the calling device' },
    DELETE: { unauthenticated: SIGNED_IN, scopedToCaller: 'signs out the calling device' },
  },
  '/api/devices/pair': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'checks a code the caller holds' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'pairs a device to the caller' },
  },
  '/api/devices/pair/start': { POST: { public: 'Called by an unpaired Mac; issues a short-lived code, rate limited per IP' } },
  '/api/devices/pair/status': {
    POST: { public: 'Polled by the unpaired Mac; needs the code and its device id, rate limited per IP' },
  },
  '/api/dictations': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/dictations' }, excludes: [DICTATION] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a dictation owned by the caller' },
  },
  '/api/dictations/polish': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'tidies the caller’s own words with their vocabulary; nothing is stored' },
  },
  '/api/downloads/linux/$file': { GET: { public: 'Public app download' } },
  '/api/downloads/mac/$file': { GET: { public: 'Public versioned app download' } },
  '/api/downloads/mac/latest': { GET: { public: 'Public app download' } },
  '/api/downloads/mac/update/$file': { GET: { public: 'Public app update artifacts' } },
  '/api/export/$id/zip': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/export/${MEETING}/zip`, params: { id: MEETING } }, status: 404 },
    },
  },
  '/api/computer': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'The authenticated owner selects the desktop. Same-origin review and agent limits are covered in mcp.test.ts.' },
  },
  '/api/agent-tasks': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Lists and reads only the signed-in account’s shared tasks. Isolation is exercised in shared-tasks.test.ts.' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Same-origin or a Mac’s own token, which may only add; every change is limited to the signed-in account’s tasks. Exercised in shared-tasks.test.ts and tickets.test.ts.' },
  },
  '/api/agent-room': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Lists only the signed-in account’s agents and messages. Isolation is exercised in agent-room.test.ts.' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Same-origin only; sends and deletes only in the signed-in account. Exercised in agent-room.test.ts.' },
  },
  '/api/vault/': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Reads only the signed-in account’s notes and projects. Isolation is exercised in vault-web.test.ts.' },
  },
  '/api/vault/log': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Reads only the signed-in account’s log. Isolation is exercised in vault-web.test.ts.' },
  },
  '/api/vault/notes/$id': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'The note is looked up under the signed-in account. Isolation is exercised in vault-web.test.ts.' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Same-origin only; the note is looked up under the signed-in account. Exercised in vault-web.test.ts.' },
  },
  '/api/vault/files/$id': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'The file’s note is looked up under the signed-in account. Exercised in vault-web.test.ts.' },
    DELETE: { unauthenticated: SIGNED_IN, scopedToCaller: 'Same-origin only; the file’s note is looked up under the signed-in account. Exercised in vault-web.test.ts.' },
  },
  '/api/browser-jobs': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Lists only jobs belonging to the signed-in account. MCP isolation is exercised in mcp.test.ts.' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Same-origin owner review and connection isolation are checked in browser job tests.' },
  },
  '/api/memory': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Only the signed-in owner can list cards, memory notes and preferences.' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'Review and updates use the authenticated owner. MCP tests cover cross-account writes and reads.' },
  },
  '/api/mcp-tokens': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/mcp-tokens', body: json({ id: MCP_TOKEN, mode: 'manual' }) },
        unchanged: () => row('SELECT agent_mode FROM mcp_tokens WHERE id = ?', MCP_TOKEN),
      },
    },
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/mcp-tokens' }, excludes: [MCP_TOKEN] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'mints a token for the caller' },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/mcp-tokens', body: json({ id: MCP_TOKEN }) },
        unchanged: () => row('SELECT revoked_at FROM mcp_tokens WHERE id = ?', MCP_TOKEN),
      },
    },
  },
  '/api/webhook-endpoints': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/webhook-endpoints' }, excludes: [WEBHOOK] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'adds an endpoint to the caller’s own account' },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/webhook-endpoints', body: json({ id: WEBHOOK, url: 'https://elsewhere.example.com/hook' }) },
        unchanged: () => row('SELECT url FROM webhook_endpoints WHERE id = ?', WEBHOOK),
      },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/webhook-endpoints', body: json({ id: WEBHOOK }) },
        unchanged: () => row('SELECT id FROM webhook_endpoints WHERE id = ?', WEBHOOK),
      },
    },
  },
  '/api/webhook-endpoints/test': {
    POST: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/webhook-endpoints/test', body: json({ id: WEBHOOK }) }, status: 404 } },
  },
  '/api/oauth/authorize': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'describes an OAuth client registration; reads no user data' },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'mints an authorization code for the caller only' },
  },
  '/api/me': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/me' }, excludes: [OWNER] } },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/me', body: json({ displayName: 'Renamed' }) },
        unchanged: () => row('SELECT display_name FROM users WHERE id = ?', OWNER),
      },
    },
  },
  '/api/media/$': {
    GET: {
      unauthenticated: { status: 401, call: { path: `/api/media/${AUDIO_KEY}`, params: { _splat: AUDIO_KEY } } },
      crossUser: { call: { path: `/api/media/${AUDIO_KEY}`, params: { _splat: AUDIO_KEY } }, status: 403 },
    },
  },
  '/api/meetings/$id': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall(), status: 404 } },
    PATCH: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('', { title: 'Mine now' }), status: 404 } },
    DELETE: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall(), status: 404 } },
  },
  '/api/meetings/$id/brief': {
    PATCH: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/brief', { contentMd: '# Mine' }), status: 404 } },
    DELETE: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/brief'), status: 404 } },
  },
  '/api/meetings/$id/chat': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: meetingCall('/chat', { messages: [{ role: 'user', content: 'Summarise' }] }), status: 404 },
    },
  },
  '/api/meetings/$id/copy': { POST: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/copy', {}), status: 404 } } },
  '/api/meetings/$id/lines/$lineId': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: lineCall({ text: 'Rewritten' }), status: 404 },
    },
    DELETE: { unauthenticated: SIGNED_IN, crossUser: { call: lineCall(), status: 404 } },
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: lineCall({ startMs: 0, endMs: 1, speakerId: null, text: 'Restored' }), status: 404 },
    },
  },
  '/api/meetings/$id/transcript': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/transcript'), status: 404 } },
  },
  '/api/meetings/$id/regenerate': {
    POST: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/regenerate', {}), status: 404 } },
  },
  '/api/meetings/$id/translate': {
    POST: { unauthenticated: SIGNED_IN, crossUser: { call: meetingCall('/translate', { to: 'en' }), status: 404 } },
  },
  '/api/meetings/list': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/meetings/list' }, excludes: [MEETING, RECORDING] } },
  },
  '/api/meetings/start': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'starts a meeting owned by the caller' } },
  '/api/notes': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: '/api/notes', body: json({ meetingId: MEETING, contentMd: 'Mine' }) }, status: 404 },
    },
  },
  '/api/onboarding/complete': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'updates the caller' } },
  '/api/ops/metrics': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'operator bearer token; aggregate counts only' },
  },
  '/api/process-recording': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a meeting owned by the caller' },
  },
  '/api/search': {
    GET: {
      unauthenticated: SIGNED_IN,
      // Matches the seeded meeting's title lexically; vectors are filtered by userId.
      crossUser: { call: { path: '/api/search?q=Test' }, excludes: [MEETING] },
    },
  },
  '/api/sessions/$id/files': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: {
          path: `/api/sessions/${MEETING}/files`,
          params: { id: MEETING },
          body: json({ role: 'summary', contentMd: '# Mine', contentHash: 'a'.repeat(64) }),
        },
        status: 404,
      },
    },
  },
  '/api/sessions/$id/finalize/': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/sessions/${RECORDING}/finalize`, params: { id: RECORDING }, body: new Uint8Array([1, 2, 3]) },
        status: 404,
      },
    },
  },
  '/api/sessions/$id/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: `/api/sessions/${RECORDING}`, params: { id: RECORDING } }, status: 404 } },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/sessions/${RECORDING}`, params: { id: RECORDING } },
        unchanged: () => row('SELECT deleted_at FROM meetings WHERE id = ?', RECORDING),
      },
    },
  },
  '/api/sessions/$id/parts/$n': {
    PUT: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: {
          path: `/api/sessions/${RECORDING}/parts/1`,
          params: { id: RECORDING, n: '1' },
          // Parts must declare exactly 8 MiB; ownership is checked before the body is read.
          headers: { 'content-length': String(8 * 1024 * 1024) },
        },
        status: 404,
      },
    },
  },
  '/api/sessions/$id/result': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: `/api/sessions/${MEETING}/result`, params: { id: MEETING } }, status: 404 } },
  },
  '/api/sessions/$id/transcript': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: `/api/sessions/${MEETING}/transcript`, params: { id: MEETING } }, status: 404 } },
  },
  '/api/sessions/$id/segments/$idx': {
    PUT: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: {
          path: `/api/sessions/${RECORDING}/segments/0`,
          params: { id: RECORDING, idx: '0' },
          body: new Uint8Array([1, 2, 3]),
          headers: { 'x-segment-duration-ms': '3000', 'x-segment-start-ms': '0', 'content-type': 'audio/mp4' },
        },
        status: 404,
      },
    },
  },
  '/api/sessions/$id/attachments/$name': {
    PUT: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: {
          path: `/api/sessions/${RECORDING}/attachments/snapshot-000001000`,
          params: { id: RECORDING, name: 'snapshot-000001000' },
          body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
          headers: { 'x-attachment-kind': 'snapshot', 'x-attachment-offset-ms': '1000', 'content-type': 'image/jpeg' },
        },
        status: 404,
      },
    },
  },
  '/api/projects/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/projects' }, excludes: [PROJECT] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a project owned by the caller' },
  },
  '/api/projects/overview': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'counts only what the caller can read; project-page.test.ts has each level and someone outside' },
  },
  '/api/projects/$id/': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/projects/${PROJECT}`, params: { id: PROJECT }, body: json({ name: 'Mine now' }) },
        unchanged: () => row('SELECT name FROM folders WHERE id = ?', PROJECT),
      },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/projects/${PROJECT}`, params: { id: PROJECT } },
        unchanged: () => row('SELECT id FROM folders WHERE id = ?', PROJECT),
      },
    },
  },
  '/api/projects/$id/people': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/projects/${PROJECT}/people`, params: { id: PROJECT } }, status: 404 },
    },
    PUT: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/projects/${PROJECT}/people`, params: { id: PROJECT }, body: json({ userId: TEAMMATE, role: 'manage' }), headers: { origin: 'https://eavesy.test' } },
        status: 404,
        unchanged: () => row('SELECT count(*) AS n FROM project_members WHERE folder_id = ?', PROJECT),
      },
    },
  },
  '/api/projects/$id/suggestions': {
    GET: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: `/api/projects/${PROJECT}/suggestions`, params: { id: PROJECT } }, status: 404 },
    },
  },
  '/api/prompts/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/prompts' }, excludes: [PROMPT] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a prompt owned by the caller' },
  },
  '/api/agent-feedback/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/agent-feedback' }, excludes: [FEEDBACK] } },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/agent-feedback', body: json({ ids: [FEEDBACK], status: 'dismissed' }) },
        unchanged: () => row('SELECT status, resolved_at FROM agent_feedback WHERE id = ?', FEEDBACK),
      },
    },
  },
  '/api/agent-feedback/apply': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/agent-feedback/apply', body: json({ promptId: PROMPT, expectedBody: 'Owner prompt body', body: 'Mine now', ids: [FEEDBACK] }) },
        unchanged: async () => [
          await row('SELECT name, body, updated_at FROM saved_prompts WHERE id = ?', PROMPT),
          await row('SELECT status FROM agent_feedback WHERE id = ?', FEEDBACK),
        ],
      },
    },
  },
  '/api/agent-feedback/merge': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: '/api/agent-feedback/merge', body: json({ promptId: PROMPT }) }, status: 404 },
    },
  },
  '/api/prompts/suggestions': {
    GET: { unauthenticated: SIGNED_IN, scopedToCaller: 'Reads only the authenticated caller’s own dictations and prompt names (filtered by actor.userId) to suggest prompts; stores nothing' },
  },
  '/api/prompts/$id': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/prompts/${PROMPT}`, params: { id: PROMPT }, body: json({ name: 'Mine now', body: 'Mine now' }) },
        unchanged: () => row('SELECT name, slug, body, use_count FROM saved_prompts WHERE id = ?', PROMPT),
      },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/prompts/${PROMPT}`, params: { id: PROMPT } },
        unchanged: () => row('SELECT id FROM saved_prompts WHERE id = ?', PROMPT),
      },
    },
  },
  '/api/sessions/': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/sessions' }, excludes: [MEETING] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a session owned by the caller' },
  },
  '/api/team': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/team' }, excludes: [TEAM] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a team owned by the caller; refused while they are in one' },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: '/api/team', body: json({ name: 'Mine now' }) }, unchanged: () => row('SELECT name FROM teams WHERE id = ?', TEAM) },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: { call: { path: '/api/team?everyone=1' }, unchanged: () => row('SELECT id FROM teams WHERE id = ?', TEAM) },
    },
  },
  '/api/team/members': {
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/team/members', body: json({ userId: TEAMMATE, role: 'admin' }) },
        unchanged: () => row('SELECT role FROM team_members WHERE user_id = ?', TEAMMATE),
      },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/team/members', body: json({ userId: TEAMMATE }) },
        unchanged: () => row('SELECT team_id FROM team_members WHERE user_id = ?', TEAMMATE),
      },
    },
  },
  '/api/team/invites': {
    POST: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/team/invites', body: json({ email: 'new@example.com' }) },
        unchanged: () => row('SELECT count(*) AS n FROM team_invites'),
      },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/team/invites', body: json({ id: TEAM_INVITE }) },
        unchanged: () => row('SELECT id FROM team_invites WHERE id = ?', TEAM_INVITE),
      },
    },
  },
  '/api/team/recordings': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/team/recordings' }, status: 404 } },
  },
  '/api/team/invites/answer': {
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'answers only an invitation addressed to the caller’s own email (team.test.ts covers another address)' },
  },
  '/api/templates': {
    GET: { unauthenticated: SIGNED_IN, crossUser: { call: { path: '/api/templates' }, excludes: [TEMPLATE] } },
    POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'creates a template owned by the caller' },
    PATCH: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: '/api/templates', body: json({ id: TEMPLATE, name: 'Mine now' }) },
        unchanged: () => row('SELECT name, system_prompt FROM prompt_templates WHERE id = ?', TEMPLATE),
      },
    },
    DELETE: {
      unauthenticated: SIGNED_IN,
      crossUser: {
        call: { path: `/api/templates?id=${TEMPLATE}` },
        unchanged: () => row('SELECT id FROM prompt_templates WHERE id = ?', TEMPLATE),
      },
    },
  },
  '/api/transcribe': { POST: { unauthenticated: SIGNED_IN, scopedToCaller: 'transcribes the caller’s upload; nothing is stored' } },
  '/api/updates/$target/$arch/$version': { GET: { public: 'Public updater manifest' } },
};

function lineCall(body?: unknown): Call {
  return { path: `/api/meetings/${MEETING}/lines/${LINE}`, params: { id: MEETING, lineId: LINE }, body };
}

interface Discovered {
  file: string;
  routeId: string;
  method: Method;
  handler: RouteHandler;
}

const discovered: Discovered[] = Object.entries(routeModules).flatMap(([file, module]) => {
  const routeId = (module.Route.options as { path?: string }).path ?? routeIdFromFile(file);
  return Object.entries(handlersOf(module.Route)).flatMap(([method, handler]) =>
    handler ? [{ file, routeId, method: method as Method, handler }] : [],
  );
});

function routeIdFromFile(file: string): string {
  return file.replace('../../src/routes', '').replace(/\.ts$/, '').replace(/\/index$/, '/');
}

function request(method: Method, call: Call): Request {
  const body = method === 'GET' ? undefined : call.body;
  const bytes = body instanceof Uint8Array ? body : null;
  const isJson = body !== undefined && !bytes;
  return new Request(`https://eavesy.test${call.path}`, {
    method,
    headers: {
      ...(isJson ? { 'content-type': 'application/json' } : {}),
      ...(bytes ? { 'content-length': String(bytes.byteLength) } : {}),
      ...call.headers,
    },
    // A string is sent as-is so tests can send malformed JSON.
    body: bytes ? requestBody(bytes) : typeof body === 'string' ? body : isJson ? JSON.stringify(body) : undefined,
  });
}

function defaultCall(routeId: string): Call {
  const params: Record<string, string> = {};
  const path = routeId.replace(/\$(\w+)|\$$/g, (_, name: string | undefined) => {
    const key = name ?? '_splat';
    params[key] = key === '_splat' ? 'users/someone/file.m4a' : 'x1';
    return params[key];
  });
  return { path, params };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  actor.userId = null;
  // rate_limits only exists once the rate-limit migration has landed.
  await testEnv.DB.prepare('DELETE FROM rate_limits').run().catch(() => undefined);
  await resetTables(
    'email_deliveries',
    'meeting_bots',
    'recording_imports',
    'personal_dictionary',
    'transcript_segments',
    'meeting_segments',
    'meeting_attachments',
    'summaries',
    'user_notes',
    'captures',
    'drops',
    'dictations',
    'prompt_templates',
    'agent_feedback',
    'saved_prompts',
    'folders',
    'mcp_tokens',
    'webhook_endpoints',
    'calendar_events',
    'calendar_connections',
    'activity_log',
    'meetings',
    'device_pairing_codes',
    'device_tokens',
    'devices',
    'team_invites',
    'team_members',
    'teams',
    'users',
  );
  await seedOwner();
});

async function seedOwner() {
  const now = Date.now();
  await insertDeviceActor(OWNER, 'device_owner');
  await insertUser(OTHER);
  await insertUser(TEAMMATE);
  await insertMeeting({ id: MEETING, userId: OWNER, status: 'complete', audioR2Key: AUDIO_KEY });
  await insertMeeting({ id: RECORDING, userId: OWNER, status: 'recording' });
  await testEnv.AUDIO_BUCKET.put(AUDIO_KEY, new Uint8Array([1, 2, 3]));
  await testEnv.AUDIO_BUCKET.put(`users/${OWNER}/captures/${CAPTURE}.png`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: 'image/png' } });
  await testEnv.DB.batch([
    testEnv.DB.prepare("INSERT INTO teams (id, name, created_by, created_at, updated_at) VALUES (?, 'Owner team', ?, ?, ?)").bind(TEAM, OWNER, now, now),
    testEnv.DB.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").bind(TEAM, OWNER, now),
    testEnv.DB.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)").bind(TEAM, TEAMMATE, now),
    testEnv.DB.prepare("INSERT INTO team_invites (id, team_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, 'invitee@example.com', 'member', ?, ?, ?)").bind(TEAM_INVITE, TEAM, OWNER, now, now + 86_400_000),
  ]);
  await testEnv.DB.batch([
    testEnv.DB.prepare("INSERT INTO recording_imports(meeting_id,user_id,fingerprint,segment_count,duration_ms,state,created_at) VALUES (?,?,'owner-file',1,1000,'processing',?)").bind(MEETING,OWNER,now),
    testEnv.DB.prepare(
      `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, text, is_final, is_edited)
       VALUES (?, ?, 0, 1000, 'Owner line', 1, 0)`,
    ).bind(LINE, MEETING),
    testEnv.DB.prepare(
      `INSERT INTO captures (id, user_id, kind, capture_mode, title, r2_key, content_type, bytes, created_at, updated_at)
       VALUES (?, ?, 'image', 'screenshot', 'Owner capture', ?, 'image/png', 3, ?, ?)`,
    ).bind(CAPTURE, OWNER, `users/${OWNER}/captures/${CAPTURE}.png`, now, now),
    testEnv.DB.prepare(
      `INSERT INTO drops (id, user_id, kind, text, preview, content_type, bytes, created_at)
       VALUES (?, ?, 'text', 'Owner drop', 'Owner drop', 'text/plain', 10, ?)`,
    ).bind(DROP, OWNER, now),
    testEnv.DB.prepare(
      `INSERT INTO prompt_templates (id, user_id, name, system_prompt, applies_to, sort_order)
       VALUES (?, ?, 'Owner template', 'Owner prompt', 'meeting', 0)`,
    ).bind(TEMPLATE, OWNER),
    testEnv.DB.prepare(
      `INSERT INTO saved_prompts (id, user_id, name, slug, body, created_at, updated_at)
       VALUES (?, ?, 'Owner prompt', 'owner-prompt', 'Owner prompt body', ?, ?)`,
    ).bind(PROMPT, OWNER, now, now),
    testEnv.DB.prepare(
      `INSERT INTO agent_feedback (id, user_id, mcp_token_id, source, kind, target_type, target_id, target_label, explanation, suggested_rewrite, status, dedupe_key, created_at)
       VALUES (?, ?, ?, 'Owner', 'poor_prompt', 'prompt', ?, 'Owner prompt', 'Owner explanation', 'Owner rewrite', 'new', 'owner_key', ?)`,
    ).bind(FEEDBACK, OWNER, MCP_TOKEN, PROMPT, now),
    testEnv.DB.prepare(
      `INSERT INTO folders (id, user_id, name, vocabulary_json, match_json) VALUES (?, ?, 'Owner project', '[]', '[]')`,
    ).bind(PROJECT, OWNER),
    testEnv.DB.prepare(
      `INSERT INTO dictations (id, user_id, title, transcript, duration_sec, created_at)
       VALUES (?, ?, 'Owner dictation', 'Owner words', 3, ?)`,
    ).bind(DICTATION, OWNER, now),
    testEnv.DB.prepare(
      `INSERT INTO mcp_tokens (id, user_id, token_hash, name, created_at) VALUES (?, ?, 'hash_owner', 'Owner', ?)`,
    ).bind(MCP_TOKEN, OWNER, now),
    testEnv.DB.prepare(
      `INSERT INTO webhook_endpoints (id, user_id, url, secret, events_json, created_at, updated_at)
       VALUES (?, ?, 'https://owner.example.com/hook', 'whsec_b3duZXI=', '["capture.created"]', ?, ?)`,
    ).bind(WEBHOOK, OWNER, now, now),
    testEnv.DB.prepare(
      `INSERT INTO calendar_connections (id, user_id, provider, account_email, refresh_token_encrypted, last_sync_at, last_attempt_at, calendars_json)
       VALUES (?, ?, 'google', 'owner@example.com', 'sealed', ?, ?, ?)`,
    ).bind(
      CALENDAR,
      OWNER,
      now,
      now,
      JSON.stringify([
        { id: 'owner@example.com', name: 'Owner', primary: true, selected: true },
        { id: 'team@group.calendar.google.com', name: 'Team', primary: false, selected: false },
      ]),
    ),
    // Under way now with a call link, so it is the owner's current meeting.
    testEnv.DB.prepare(
      `INSERT INTO calendar_events (id, user_id, connection_id, provider_event_id, title, starts_at, ends_at, meeting_url, participants_json)
       VALUES (?, ?, ?, 'g_owner', 'Owner event', ?, ?, 'https://meet.google.com/abc-defg-hij', '[{"email":"guest@example.com","name":null}]')`,
    ).bind(EVENT, OWNER, CALENDAR, now - 60_000, now + 30 * 60_000),
    // Not yet confirmed by the provider, so cancelling it makes no provider call.
    testEnv.DB.prepare(
      `INSERT INTO meeting_bots (id, user_id, provider, meeting_url, platform, status, created_at, updated_at)
       VALUES (?, ?, 'eavesy', 'https://meet.google.com/abc-defg-hij', 'meet', 'scheduling', ?, ?)`,
    ).bind(BOT, OWNER, now, now),
    testEnv.DB.prepare(
      `INSERT INTO email_deliveries (id, user_id, meeting_id, kind, recipient, idempotency_key, provider, status, created_at, updated_at)
       VALUES ('eml_owner', ?, ?, 'meeting_recap', 'owner@example.com', ?, 'resend', 'sent', ?, ?)`,
    ).bind(OWNER, MEETING, `meeting_recap:${MEETING}:owner@example.com`, now, now),
  ]);
}

describe('API authorization coverage', () => {
  it('has a policy for every route and method', () => {
    expect(discovered.length).toBeGreaterThan(40);
    const missing = discovered
      .filter(({ routeId, method }) => !POLICIES[routeId]?.[method])
      .map(({ routeId, method, file }) => `${method} ${routeId} (${file})`);
    expect(missing).toEqual([]);
  });

  it('has no policy for a route or method that no longer exists', () => {
    const live = new Set(discovered.map(({ routeId, method }) => `${method} ${routeId}`));
    const stale = Object.entries(POLICIES).flatMap(([routeId, methods]) =>
      Object.keys(methods).map((method) => `${method} ${routeId}`).filter((key) => !live.has(key)),
    );
    expect(stale).toEqual([]);
  });
});

describe.each(discovered.filter(({ routeId, method }) => POLICIES[routeId]?.[method]))(
  '$method $routeId',
  ({ routeId, method, handler }) => {
    const policy = POLICIES[routeId][method]!;
    if ('public' in policy) {
      it.skip(`is public: ${policy.public}`, () => undefined);
      return;
    }

    it(`answers ${policy.unauthenticated.status} without credentials, before reading the body`, async () => {
      const call = policy.unauthenticated.call ?? defaultCall(routeId);
      const body = method === 'GET' ? undefined : (call.body ?? '{not json');
      const response = await handler({
        request: request(method, { ...call, body }),
        params: call.params ?? {},
      });
      expect(response.status).toBe(policy.unauthenticated.status);
    });

    const crossUser = policy.crossUser;
    if (!crossUser) return;

    // Positive control: the owner making the same call gets through, so the
    // other user's 404 comes from ownership, not from a fixture that doesn't fit.
    it('lets the owner make the same call', async () => {
      const before = 'unchanged' in crossUser ? await crossUser.unchanged() : null;
      actor.userId = OWNER;
      const response = await handler({ request: request(method, crossUser.call), params: crossUser.call.params ?? {} });
      const text = 'excludes' in crossUser ? await response.text() : (await response.arrayBuffer(), '');
      expect({ status: response.status, body: text.slice(0, 300) }).toMatchObject({
        status: expect.toSatisfy((status: number) => status >= 200 && status < 300) as number,
      });
      if ('unchanged' in crossUser) expect(await crossUser.unchanged()).not.toEqual(before);
      if ('excludes' in crossUser) for (const id of crossUser.excludes) expect(text).toContain(id);
    });
    it('does not expose or change another user’s data', async () => {
      const before = 'unchanged' in crossUser ? await crossUser.unchanged() : null;
      actor.userId = OTHER;
      const response = await handler({ request: request(method, crossUser.call), params: crossUser.call.params ?? {} });
      if ('status' in crossUser) expect(response.status).toBe(crossUser.status);
      if ('unchanged' in crossUser) expect(await crossUser.unchanged()).toEqual(before);
      if ('excludes' in crossUser) {
        expect(response.status).toBe(200);
        const text = await response.text();
        for (const id of crossUser.excludes) expect(text).not.toContain(id);
      }
    });
  },
);

it('translates unknown-language meeting lines and finishes with a reusable cache', async () => {
  actor.userId = OWNER;
  const route = routeModules['../../src/routes/api/meetings/$id/translate.ts'].Route;
  const post = handlersOf(route).POST!;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post({ request: new Request(`https://test/api/meetings/${MEETING}/translate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'es' }),
    }), params: { id: MEETING } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ remaining: 0, lines: { [LINE]: 'Translated: Owner line' } });
  }
});
