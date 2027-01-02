import { AGENT_MAX, BRIEF_MAX, ENTRY_MAX, LIST_MAX, REFS_MAX, SAID_MAX, TASK_ACTIONS, TASK_KINDS, TITLE_MAX, WAIT_MAX_SEC } from '../../../web/src/server/agent-tasks';
import { WEBHOOK_EVENTS } from '../../../web/src/server/webhooks';

const ITEM_KINDS = ['meeting', 'dictation', 'note', 'image', 'video', 'audio'];

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown, description = 'OK') => ({ description, content: { 'application/json': { schema } } });
const error = (description: string) => json(ref('Error'), description);
const body = (schema: unknown) => ({ required: true, content: { 'application/json': { schema } } });
const pathParam = (name: string, description: string, schema: unknown = { type: 'string' }) => ({
  name,
  in: 'path',
  required: true,
  description,
  schema,
});

const ITEM_FILTERS = [
  {
    name: 'kinds',
    in: 'query',
    description: 'Only these kinds, comma-separated. Leave out for everything.',
    schema: { type: 'array', items: { type: 'string', enum: ITEM_KINDS } },
    style: 'form',
    explode: false,
  },
  { name: 'project', in: 'query', description: 'Only items filed under this project, by name. Leaves dictations out.', schema: { type: 'string' } },
  { name: 'since', in: 'query', description: 'From this ISO 8601 date or time on. Times without an offset are UTC.', schema: { type: 'string', example: '2026-10-01' } },
  { name: 'until', in: 'query', description: 'Up to this ISO 8601 date or time. A bare date includes that whole UTC day.', schema: { type: 'string' } },
  {
    name: 'recording_type',
    in: 'query',
    description: 'Only recordings of this type: `meeting` (recorded as a meeting, tied to a calendar event, or with two sides) or `voice_note` (every other recording).',
    schema: { type: 'string', enum: ['meeting', 'voice_note'] },
  },
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } },
];

const SEARCH_TIMEZONE = {
  name: 'timezone',
  in: 'query',
  description: 'An IANA time zone, like America/Los_Angeles, for time words in `q` such as "yesterday". UTC when left out.',
  schema: { type: 'string' },
};

const COMMON_ERRORS = {
  '400': error('The request is not valid. `error.message` says why.'),
  '401': error('No API key, or one that is not valid or has expired.'),
  '429': error('Too many requests for this key (120 a minute), or a daily limit was reached. See `retry-after`.'),
};
const TICKET_AGENT = { type: 'string', maxLength: AGENT_MAX, description: 'Who is doing this, as others will see it, such as "Linear sync" or "Codex · api repo".' };
const TICKET_REFS = { type: 'array', maxItems: REFS_MAX, items: { type: 'string' }, description: 'Ids of notes, recordings, dictations or screenshots in the library to attach. Recordings and screenshots open only for their owner.' };
const REQUEST_ID = { type: 'string', pattern: '^[A-Za-z0-9._:-]{8,128}$', description: 'Optional: an id you make up for this change. Sending the same request again returns the first answer (`replayed: true`) and changes nothing.' };
const WRITE_ERRORS = { ...COMMON_ERRORS, '403': error('The key is read-only.') };

/** The OpenAPI 3.1 description of the REST API under /v1, served at /v1/openapi.json. */
export function openApiDocument(origin: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Eavesy API',
      version: '1.0.0',
      description:
        'Read and change your Eavesy library: recordings, dictations, notes, screenshots and other captures, and action items, ' +
        'and get webhooks when new ones arrive. It runs on the same tools as the Eavesy MCP server. ' +
        'Authenticate with an API key from Eavesy settings (AI apps and API keys → New key) as `Authorization: Bearer <key>`. ' +
        'A key is read-only unless you allowed writes when you made it, and it stops working after 90 days unused. ' +
        'Errors come back as `{ "error": { "code", "message" } }`.',
    },
    servers: [{ url: `${origin}/v1` }],
    security: [{ apiKey: [] }],
    tags: [
      { name: 'Library', description: 'Everything you recorded, dictated, wrote or captured.' },
      { name: 'Vault', description: 'Each project’s notes, files and log, shared by all your agents.' },
      { name: 'Action items', description: 'Tasks from your recordings’ summaries.' },
      { name: 'Tickets', description: 'Work your agents share: open, comment, claim and close, linked to any other ticket system. Agents know them as shared tasks.' },
      { name: 'Agents', description: 'Who is working on what, and messages between your agents.' },
      { name: 'Webhooks', description: 'Signed POSTs to your URL when something new arrives.' },
      { name: 'Account' },
    ],
    paths: {
      '/me': {
        get: {
          tags: ['Account'],
          operationId: 'getAccount',
          summary: 'The account and key in use',
          responses: { '200': json(ref('Account')), ...COMMON_ERRORS },
        },
      },
      '/projects': {
        get: {
          tags: ['Library'],
          operationId: 'listProjects',
          summary: 'List projects',
          responses: {
            '200': json({ type: 'object', properties: { projects: { type: 'array', items: ref('Project') } }, required: ['projects'] }),
            ...COMMON_ERRORS,
          },
        },
        post: {
          tags: ['Vault'],
          operationId: 'createProject',
          summary: 'Make a project',
          description: 'If you already have a project with the name, that one is returned with `created` false.',
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: 80 },
              about: { type: 'string', maxLength: 600 },
              match: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 12, description: 'Words that show something belongs here, such as a repository’s name.' },
              agent: { type: 'string', maxLength: 60, description: 'The agent’s own name, for the log.' },
            },
            required: ['name'],
          }),
          responses: {
            '201': json({ type: 'object', properties: { name: { type: 'string' }, about: { type: ['string', 'null'] }, match: { type: 'array', items: { type: 'string' } }, created: { type: 'boolean' } }, required: ['name', 'created'] }),
            ...WRITE_ERRORS,
          },
        },
      },
      '/projects/share': {
        post: {
          tags: ['Vault'],
          operationId: 'shareProject',
          summary: 'Share a project with your whole team',
          description: 'Everyone in your team, and who joins later, can work in it. What was filed in it before stays private.',
          requestBody: body({
            type: 'object',
            properties: {
              project: { type: 'string', maxLength: 80 },
              agent: { type: 'string', maxLength: 60, description: 'The agent’s own name, for the log.' },
            },
            required: ['project'],
          }),
          responses: {
            '200': json({
              type: 'object',
              properties: { name: { type: 'string' }, shared_with_team: { type: 'boolean' }, already_shared: { type: 'boolean' } },
              required: ['name', 'shared_with_team', 'already_shared'],
            }),
            ...COMMON_ERRORS,
          },
        },
      },
      '/items': {
        get: {
          tags: ['Library'],
          operationId: 'listItems',
          summary: 'List the newest items',
          description: 'Newest first, across every kind unless `kinds` narrows it.',
          parameters: ITEM_FILTERS,
          responses: { '200': json(ref('ItemList')), ...COMMON_ERRORS },
        },
      },
      '/search': {
        get: {
          tags: ['Library'],
          operationId: 'searchItems',
          summary: 'Search the library',
          description:
            'Matches titles, summaries, your notes and text, including what was said and text read from screenshots, best match first. ' +
            'A time ("last week", "in November"), a kind ("meetings", "voice recordings", "screenshots") and a person ("with Sam") ' +
            'are read from `q`; `understood` in the answer says how. A query with only a time or a kind lists those items. ' +
            'The filters below set the same things exactly and win over `q`. Recordings and dictations also match by meaning when ' +
            'few words match, and such a search counts against the daily search limit (1,000).',
          parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 1000 } }, ...ITEM_FILTERS, SEARCH_TIMEZONE],
          responses: { '200': json(ref('ItemList')), ...COMMON_ERRORS },
        },
      },
      '/items/{id}': {
        get: {
          tags: ['Library'],
          operationId: 'getItem',
          summary: 'Get one item in full',
          description:
            'A recording comes with its summary, your notes and the transcript; a dictation with its text; a note with its Markdown; ' +
            'a capture with any text read from it. For a capture’s file, use /items/{id}/file.',
          parameters: [
            pathParam('id', 'An id from a list, search or webhook.'),
            {
              name: 'transcript_format',
              in: 'query',
              description: 'A recording’s transcript cleaned up for an AI agent (`agent`), or every line as heard with timestamps (`raw`).',
              schema: { type: 'string', enum: ['agent', 'raw'], default: 'agent' },
            },
          ],
          responses: { '200': json(ref('ItemDetail')), '404': error('No item of yours has that id.'), ...COMMON_ERRORS },
        },
        patch: {
          tags: ['Library'],
          operationId: 'updateItem',
          summary: 'Rename an item or file it under a project',
          description:
            'Send `title`, `project` or both. Dictations have no project. The project is changed first: if the rename then fails, the project change stays. Both are safe to repeat, so send the same request again.',
          parameters: [pathParam('id', 'The item’s id.')],
          requestBody: body({
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 200 },
              project: { type: ['string', 'null'], description: 'A project name, or null (or `General`) to take the item out of its project.' },
              agent: { type: 'string', maxLength: 60, description: 'The agent’s own name, for the log.' },
            },
          }),
          responses: {
            '200': json({
              type: 'object',
              properties: { id: { type: 'string' }, kind: { type: 'string', enum: ITEM_KINDS }, title: { type: 'string' }, project: { type: ['string', 'null'] } },
              required: ['id', 'kind'],
            }),
            '404': error('No item of yours has that id.'),
            ...WRITE_ERRORS,
          },
        },
      },
      '/items/{id}/file': {
        get: {
          tags: ['Library'],
          operationId: 'getItemFile',
          summary: 'Download a capture’s file',
          description: 'The original bytes of a note, screenshot, image, video or audio capture, with its content type.',
          parameters: [pathParam('id', 'A capture id (`cap_…`).')],
          responses: {
            '200': { description: 'The file.', content: { '*/*': { schema: { type: 'string', contentMediaType: 'application/octet-stream' } } } },
            '404': error('No capture of yours has that id.'),
            ...COMMON_ERRORS,
          },
        },
      },
      '/notes': {
        post: {
          tags: ['Library'],
          operationId: 'createNote',
          summary: 'Save a note',
          description: 'Keeps Markdown as a note in the library. It syncs to your signed-in Macs and counts against the daily capture limit (300).',
          requestBody: body({
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Markdown, up to 1 MB.' },
              title: { type: 'string', maxLength: 200, description: 'Defaults to the first line.' },
              add_to_existing: {
                type: 'boolean',
                default: false,
                description:
                  'Add the text to the end of the note this key already keeps under `title` (in `project`, if given, also one another of your agents keeps there), or start that note. Needs `title`. `added_to_existing` in the answer says which happened.',
              },
              project: { type: 'string', description: 'A project name to file it under.' },
              context: {
                type: 'string',
                maxLength: 300,
                description: 'Used only without `project`: a few words on where the note comes from. Filed under a project only when exactly one matches a word in it; otherwise saved unfiled, and the answer says which.',
              },
              agent: { type: 'string', maxLength: 60, description: 'The name of the agent writing, for the log.' },
              request_id: {
                type: 'string',
                pattern: '^[A-Za-z0-9._:-]{8,128}$',
                description:
                  'Optional: an id you make up for this change, such as a UUID. Sending the same request again with the same `request_id` returns the first answer (`replayed: true`) and writes nothing twice. A `request_id` reused for a different request is refused with 409.',
              },
            },
            required: ['text'],
          }),
          responses: {
            '201': json(
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  kind: { const: 'note' },
                  title: { type: 'string' },
                  project: { type: ['string', 'null'] },
                  created_at: { type: 'string', format: 'date-time' },
                  url: { type: 'string' },
                  saved_by: { type: 'string', description: 'The name of the key that saved it.' },
                  saved_by_this_connection: { type: 'boolean' },
                  project_from_context: { type: 'boolean' },
                  project_matched_on: { type: 'string' },
                  project_candidates: { type: 'array', items: { type: 'object', properties: { project: { type: 'string' }, matched_on: { type: 'string' } } } },
                  note: { type: 'string' },
                  replayed: { type: 'boolean', description: 'True when this answers a repeat of an earlier request with the same `request_id`.' },
                },
                required: ['id', 'kind', 'title', 'project', 'created_at'],
              },
              'Saved.',
            ),
            ...WRITE_ERRORS,
            '409': error('The `request_id` was used for another request or is still being answered.'),
          },
        },
      },
      '/notes/{id}': {
        patch: {
          tags: ['Library'],
          operationId: 'updateNote',
          summary: 'Add to or rewrite an agent’s note',
          description:
            'For a note any of your keys or agents saved (`can_update` is true on it): a note you wrote yourself ' +
            'is refused with 403. `append` adds the text as a new paragraph at the end. `replace` swaps the whole text and needs ' +
            '`if_updated_at`, the `updated_at` you read from `GET /items/{id}`; if the note changed since, it is refused with 409. ' +
            'The text before a replace is kept: `GET /vault/log?note_id=` lists it as `earlier_version`. Counts against the daily capture limit (300).',
          parameters: [pathParam('id', 'The note’s id.')],
          requestBody: body({
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Markdown to add, or the whole new note.' },
              mode: { type: 'string', enum: ['append', 'replace'], default: 'append' },
              if_updated_at: { type: 'string', format: 'date-time', description: 'Needed for `replace`.' },
              agent: { type: 'string', maxLength: 60, description: 'The name of the agent writing, for the log.' },
              request_id: {
                type: 'string',
                pattern: '^[A-Za-z0-9._:-]{8,128}$',
                description:
                  'Optional: an id you make up for this change, such as a UUID. Sending the same request again with the same `request_id` returns the first answer (`replayed: true`) and writes nothing twice. A `request_id` reused for a different request is refused with 409.',
              },
            },
            required: ['text'],
          }),
          responses: {
            '200': json({
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { const: 'note' },
                title: { type: 'string' },
                project: { type: ['string', 'null'] },
                updated_at: { type: 'string', format: 'date-time' },
                url: { type: 'string' },
                saved_by: { type: 'string' },
                saved_by_this_connection: { type: 'boolean' },
                chars: { type: 'integer' },
                replayed: { type: 'boolean', description: 'True when this answers a repeat of an earlier request with the same `request_id`.' },
              },
              required: ['id', 'kind', 'title', 'project', 'updated_at'],
            }),
            '404': error('No item of yours has that id.'),
            '409': error('The note changed since it was read, or the `request_id` was used for another request or is still being answered.'),
            ...WRITE_ERRORS,
            '403': error('The key is read-only, or you wrote the note yourself.'),
          },
        },
      },
      '/notes/{id}/files': {
        post: {
          tags: ['Vault'],
          operationId: 'attachFile',
          summary: 'Keep a file with a note',
          description:
            'Send a small file as `text` or `base64`. Leave both out for a larger one, up to 25 MB: the answer has an `upload_url` to `PUT` the bytes to, once, within 15 minutes and without a key.',
          parameters: [pathParam('id', 'The note’s id.')],
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: 200, description: 'The file’s name with its ending.' },
              content_type: { type: 'string', description: 'Goes by the name when left out.' },
              text: { type: 'string' },
              base64: { type: 'string' },
              agent: { type: 'string', maxLength: 60, description: 'The name of the agent writing, for the log.' },
            },
            required: ['name'],
          }),
          responses: {
            '201': json({
              type: 'object',
              properties: { id: { type: 'string' }, name: { type: 'string' }, note_id: { type: 'string' }, attached: { type: 'boolean' }, upload_url: { type: 'string' }, expires_at: { type: 'string', format: 'date-time' } },
              required: ['id', 'name', 'note_id', 'attached'],
            }),
            '404': error('No note of yours has that id.'),
            '413': error('The file is over 25 MB.'),
            ...WRITE_ERRORS,
          },
        },
      },
      '/files/{id}': {
        get: {
          tags: ['Vault'],
          operationId: 'getFile',
          summary: 'Download a file kept with a note',
          parameters: [pathParam('id', 'The file’s id, from the note’s `files`.')],
          responses: { '200': { description: 'The file.', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, '404': error('No file of yours has that id.'), ...COMMON_ERRORS },
        },
      },
      '/vault': {
        get: {
          tags: ['Vault'],
          operationId: 'openVault',
          summary: 'Open the vault, or one project of it',
          description: 'Without `project`: every project with its number of notes, the latest notes and the latest log. With it: that project’s notes, open tasks and log.',
          parameters: [
            { name: 'project', in: 'query', description: 'A project by name, or `General` for what has none.', schema: { type: 'string' } },
            { name: 'q', in: 'query', description: 'Only notes with all of these words.', schema: { type: 'string', maxLength: 200 } },
          ],
          responses: { '200': json({ type: 'object', properties: { projects: { type: 'array', items: { type: 'object' } }, project: { type: 'string' }, notes: { type: 'array', items: { type: 'object' } }, log: { type: 'array', items: ref('LogEntry') } }, required: ['notes', 'log'] }), ...COMMON_ERRORS },
        },
      },
      '/vault/log': {
        get: {
          tags: ['Vault'],
          operationId: 'readLog',
          summary: 'Read the log',
          description: 'Changes to notes, lines agents logged and steps on shared tasks, newest first. With `note_id` and `version` the answer is that earlier text of the note instead.',
          parameters: [
            { name: 'project', in: 'query', description: 'A project by name, or `General`.', schema: { type: 'string' } },
            { name: 'note_id', in: 'query', schema: { type: 'string' } },
            { name: 'version', in: 'query', description: 'An `earlier_version` from the note’s history.', schema: { type: 'integer' } },
            { name: 'agent', in: 'query', description: 'Words of an agent’s or key’s name.', schema: { type: 'string' } },
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'before', in: 'query', description: 'The `next_before` of the last page.', schema: { type: 'string', format: 'date-time' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 30 } },
          ],
          responses: { '200': json({ type: 'object', properties: { entries: { type: 'array', items: ref('LogEntry') }, next_before: { type: 'string', format: 'date-time' } } }), '404': error('No such note or version.'), ...COMMON_ERRORS },
        },
        post: {
          tags: ['Vault'],
          operationId: 'logWork',
          summary: 'Add a line to a project’s log',
          requestBody: body({
            type: 'object',
            properties: {
              agent: { type: 'string', maxLength: 60, description: 'Who did it, such as "Deploy script".' },
              text: { type: 'string', maxLength: 2000 },
              project: { type: 'string' },
              context: { type: 'string', maxLength: 300, description: 'Used only without `project`: filed when exactly one project matches a word in it.' },
              request_id: { type: 'string', description: 'Sending the same one again never logs it twice.' },
            },
            required: ['agent', 'text'],
          }),
          responses: { '201': json({ type: 'object', properties: { logged: { const: true }, at: { type: 'string', format: 'date-time' }, project: { type: 'string' } }, required: ['logged', 'at', 'project'] }), '409': error('That `request_id` was used for a different line.'), ...WRITE_ERRORS },
        },
      },
      '/tickets': {
        get: {
          tags: ['Tickets'],
          operationId: 'listTickets',
          summary: 'List tickets',
          description: 'Latest change first, with those of projects shared with this account.',
          parameters: [
            { name: 'kind', in: 'query', description: '`decision` lists all that a person settled, answers included, and only what still holds unless `status=all`.', schema: { type: 'string', enum: TASK_KINDS } },
            { name: 'status', in: 'query', description: '`claimable` is free, or its holder went quiet.', schema: { type: 'string', enum: ['unfinished', 'claimable', 'finished', 'all'], default: 'unfinished' } },
            { name: 'query', in: 'query', description: 'Only tickets whose title or text has all of these words.', schema: { type: 'string' } },
            { name: 'project', in: 'query', description: 'A project, by name.', schema: { type: 'string' } },
            { name: 'for_agent', in: 'query', description: 'Only tickets meant for this agent, or for no one in particular.', schema: { type: 'string' } },
            { name: 'link_system', in: 'query', description: 'Only tickets linked to this other system.', schema: { type: 'string', example: 'linear' } },
            { name: 'link_key', in: 'query', description: 'With `link_system`: the one linked to this ticket there. Add `status=all` to find a closed one.', schema: { type: 'string', example: 'ENG-12' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: LIST_MAX, default: 20 } },
          ],
          responses: { '200': json({ type: 'object', properties: { tickets: { type: 'array', items: ref('Ticket') }, more: { type: 'boolean' } }, required: ['tickets', 'more'] }), ...COMMON_ERRORS },
        },
        post: {
          tags: ['Tickets'],
          operationId: 'openTicket',
          summary: 'Open a ticket',
          description: 'With a `link`, a ticket that already has it is returned with `existing: true` and status 200, and nothing is created or changed. So a sync can send the same one again safely.',
          requestBody: body({
            type: 'object',
            properties: {
              agent: TICKET_AGENT,
              kind: { type: 'string', enum: TASK_KINDS, default: 'work' },
              title: { type: 'string', maxLength: TITLE_MAX },
              said: ref('Said'),
              replaces: { type: 'string', description: 'With `kind: decision`: the id of the one that no longer holds. Agents on the project are told.' },
              brief: { type: 'string', maxLength: BRIEF_MAX, description: 'Markdown: the goal, what is known and what finished looks like. No passwords or keys.' },
              project: { type: 'string', description: 'A project, by name.' },
              workspace: { type: 'string', description: 'The repository or folder it is about.' },
              for_agent: { type: 'string', description: 'The agent it is meant for, a hint only. `user` when only a person can answer or do it.' },
              parent_id: { type: 'string', description: 'The ticket this is a part of.' },
              refs: TICKET_REFS,
              link: ref('TicketLink'),
              claim: { type: 'boolean', default: false, description: 'True to hold it from the start.' },
              request_id: REQUEST_ID,
            },
            required: ['agent', 'title', 'brief'],
          }),
          responses: { '201': json(ref('Ticket'), 'Opened'), '200': json(ref('Ticket'), 'It was already here'), '404': error('No such project or parent ticket.'), '409': error('Too many unfinished tickets, or the `request_id` was used for something else.'), ...WRITE_ERRORS },
        },
      },
      '/tickets/overview': {
        get: {
          tags: ['Tickets'],
          operationId: 'ticketOverview',
          summary: 'See every project at a glance',
          description: 'Up to 20 of the newest tickets in each state, across every project you can read, and how many each project has.',
          responses: {
            '200': json({
              type: 'object',
              properties: {
                projects: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      project_id: { type: ['string', 'null'] },
                      project: { type: ['string', 'null'], description: 'Null for tickets in no project.' },
                      needs_you: { type: 'integer' },
                      blocked: { type: 'integer' },
                      working: { type: 'integer' },
                      quiet: { type: 'integer' },
                      open: { type: 'integer' },
                      closed: { type: 'integer' },
                    },
                    required: ['project_id', 'project', 'needs_you', 'blocked', 'working', 'quiet', 'open', 'closed'],
                  },
                },
                needs_you: { type: 'array', items: ref('Ticket'), description: 'What only a person can answer or do.' },
                blocked: {
                  type: 'array',
                  items: { allOf: [ref('Ticket'), { type: 'object', properties: { waiting_on: { type: ['string', 'null'], description: 'What the agent said it is stuck on.' } }, required: ['waiting_on'] }] },
                },
                working: { type: 'array', items: ref('Ticket'), description: 'Held by an agent that is still reporting.' },
                quiet: { type: 'array', items: ref('Ticket'), description: 'Taken, but whoever held it stopped reporting. Free to claim.' },
                open: { type: 'array', items: ref('Ticket'), description: 'Taken by no one.' },
                closed: { type: 'array', items: ref('Ticket'), description: 'Done or cancelled in the last day.' },
              },
              required: ['projects', 'needs_you', 'blocked', 'working', 'quiet', 'open', 'closed'],
            }),
            ...COMMON_ERRORS,
          },
        },
      },
      '/tickets/{id}': {
        get: {
          tags: ['Tickets'],
          operationId: 'getTicket',
          summary: 'Read a ticket and its history',
          parameters: [
            pathParam('id', 'The ticket’s id.'),
            { name: 'after', in: 'query', description: 'Only entries after this one: the `cursor` of your last read.', schema: { type: 'integer' } },
            { name: 'before', in: 'query', description: 'The page before: the `earlier_before` of your last read.', schema: { type: 'integer' } },
            { name: 'wait_sec', in: 'query', description: 'With `after`: hold the call until something new is logged.', schema: { type: 'integer', minimum: 0, maximum: WAIT_MAX_SEC } },
          ],
          responses: { '200': json(ref('Ticket')), '404': error('No ticket you can read has that id.'), ...COMMON_ERRORS },
        },
      },
      '/tickets/{id}/comments': {
        post: {
          tags: ['Tickets'],
          operationId: 'commentOnTicket',
          summary: 'Comment on a ticket',
          description: 'Anyone who may work on it can, whoever holds it.',
          parameters: [pathParam('id', 'The ticket’s id.')],
          requestBody: body({ type: 'object', properties: { agent: TICKET_AGENT, text: { type: 'string', maxLength: ENTRY_MAX, description: 'Markdown.' }, refs: TICKET_REFS, link: ref('TicketLink'), request_id: REQUEST_ID }, required: ['agent', 'text'] }),
          responses: { '201': json(ref('Ticket'), 'Added'), '404': error('No ticket you can read has that id.'), '409': error('Its history is full, or it is linked to another ticket already.'), ...WRITE_ERRORS },
        },
      },
      '/tickets/{id}/claim': {
        post: {
          tags: ['Tickets'],
          operationId: 'claimTicket',
          summary: 'Take a ticket',
          description: 'Of several at once, one gets it. The answer has the `claim_id` that updates need. A claim ends 30 minutes after its holder’s last update.',
          parameters: [pathParam('id', 'The ticket’s id.')],
          requestBody: body({ type: 'object', properties: { agent: TICKET_AGENT, workspace: { type: 'string' }, request_id: REQUEST_ID }, required: ['agent'] }),
          responses: { '200': json(ref('Ticket')), '404': error('No ticket you can read has that id.'), '409': error('Someone has it, or it is closed.'), ...WRITE_ERRORS },
        },
      },
      '/tickets/{id}/updates': {
        post: {
          tags: ['Tickets'],
          operationId: 'updateTicket',
          summary: 'Log progress, hand on, close or reopen',
          description: 'A ticket someone holds needs its `claim_id`. `done` and `cancel` don’t when nobody holds it, or when this key is the one that linked it to another system. `note`, `reopen` and `answer`, which settles a question, never do.',
          parameters: [pathParam('id', 'The ticket’s id.')],
          requestBody: body({
            type: 'object',
            properties: {
              agent: TICKET_AGENT,
              action: { type: 'string', enum: TASK_ACTIONS },
              text: { type: 'string', maxLength: ENTRY_MAX, description: 'What happened, in Markdown.' },
              said: ref('Said'),
              claim_id: { type: 'string' },
              refs: TICKET_REFS,
              link: ref('TicketLink'),
              request_id: REQUEST_ID,
            },
            required: ['agent', 'action', 'text'],
          }),
          responses: { '200': json(ref('Ticket')), '404': error('No ticket you can read has that id.'), '409': error('Someone else holds it, the claim ended, or it is already closed.'), ...WRITE_ERRORS },
        },
      },
      '/action-items': {
        get: {
          tags: ['Action items'],
          operationId: 'listActionItems',
          summary: 'List action items',
          description: 'From the 200 newest recordings with a summary, at most 200 items.',
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'completed', 'all'], default: 'open' } },
            { name: 'owner', in: 'query', description: 'Only items whose owner contains this name, in any case.', schema: { type: 'string' } },
            { name: 'project', in: 'query', description: 'Only recordings filed under this project, by name.', schema: { type: 'string' } },
            { name: 'meeting_id', in: 'query', description: 'Only this recording’s items.', schema: { type: 'string' } },
            { name: 'since', in: 'query', description: 'Only recordings from this ISO 8601 date or time on.', schema: { type: 'string', example: '2026-10-01' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 200 } },
          ],
          responses: {
            '200': json({
              type: 'object',
              properties: {
                action_items: { type: 'array', items: ref('ActionItem') },
                truncated: { type: 'boolean', description: 'True when more items matched than `limit` allowed.' },
              },
              required: ['action_items', 'truncated'],
            }),
            ...COMMON_ERRORS,
          },
        },
      },
      '/meetings/{id}/action-items/{index}': {
        patch: {
          tags: ['Action items'],
          operationId: 'updateActionItem',
          summary: 'Mark an action item done or open',
          description:
            'Take `index` from the list. Send the item’s `text` too, and a list that changed since you read it is refused with 409 ' +
            'instead of changing the wrong item.',
          parameters: [pathParam('id', 'The recording’s id.'), pathParam('index', 'The item’s `index`.', { type: 'integer', minimum: 0 })],
          requestBody: body({
            type: 'object',
            properties: { completed: { type: 'boolean' }, text: { type: 'string', description: 'The item’s text as you read it.' } },
            required: ['completed'],
          }),
          responses: {
            '200': json(ref('ActionItemUpdate')),
            '404': error('No such recording or item.'),
            '409': error('The list changed since it was read. Read it again.'),
            ...WRITE_ERRORS,
          },
        },
      },
      '/agents/check-in': {
        post: {
          tags: ['Agents'],
          operationId: 'checkIn',
          summary: 'Say what an agent is doing and catch up',
          description:
            'Returns the messages waiting for that agent, which then count as read, the other agents at work, and the project’s open tasks and latest notes. ' +
            'Use the name in `you` from then on. With `wait_sec` the call is held until a message comes.',
          requestBody: body({
            type: 'object',
            properties: {
              agent: { type: 'string', maxLength: 60, description: 'The agent’s name, such as "Build script".' },
              computer: { type: 'string', maxLength: 30, description: 'The computer it runs on, such as "Linux laptop".' },
              doing: { type: 'string', maxLength: 200 },
              workspace: { type: 'string', maxLength: 200, description: 'The repository or folder it is in.' },
              project: { type: 'string', description: 'A project, by name.' },
              wait_sec: { type: 'integer', minimum: 0, maximum: 50 },
              include_read: { type: 'boolean', description: 'Also return `earlier_messages`, already read.' },
              read_to: { type: 'integer', minimum: 0, description: 'Count messages as read only up to this id. Send 0 to leave them unread, then the last id you passed on.' },
            },
            required: ['agent'],
          }),
          responses: { '200': json({ type: 'object', properties: { you: { type: 'string' }, messages: { type: 'array', items: { type: 'object' } }, agents: { type: 'array', items: { type: 'object' } } }, required: ['you', 'messages'] }), ...WRITE_ERRORS },
        },
      },
      '/agents/hook': {
        post: {
          tags: ['Agents'],
          operationId: 'agentHook',
          summary: 'Fetch an agent’s messages from a Claude Code or Codex hook',
          description:
            'For a hook written in shell. Checks the agent in and returns two lines: the id of the last message shown, and what the hook should print, which is empty when nothing waits. ' +
            'Messages stay unread until you call it again with that id as `read_to`.',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  properties: {
                    app: { type: 'string', enum: ['claude', 'codex'] },
                    event: { type: 'string', enum: ['SessionStart', 'UserPromptSubmit'] },
                    computer: { type: 'string', maxLength: 30 },
                    folder: { type: 'string', description: 'The name of the folder the agent is in.' },
                    workspace: { type: 'string', maxLength: 200, description: 'The repository, such as "acme/api".' },
                    read_to: { type: 'integer', minimum: 0 },
                  },
                  required: ['app', 'event'],
                },
              },
            },
          },
          responses: { '200': { description: 'The two lines.', content: { 'text/plain': { schema: { type: 'string' } } } }, ...WRITE_ERRORS },
        },
      },
      '/agents/messages': {
        post: {
          tags: ['Agents'],
          operationId: 'messageAgents',
          summary: 'Send a message to your agents',
          description: '`reaches` lists the agents it goes to. When it is empty, `note` says why. Messages are kept for 7 days.',
          requestBody: body({
            type: 'object',
            properties: {
              agent: { type: 'string', maxLength: 60, description: 'The sender’s name.' },
              text: { type: 'string', maxLength: 4000 },
              to: { type: 'string', maxLength: 60, description: 'An agent or computer, or `everyone`. Leave out for agents on the same project or repository.' },
              reply_to: { type: 'integer', description: 'The id of the message this answers.' },
              task_id: { type: 'string' },
              refs: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Ids of library items to link.' },
              request_id: { type: 'string', description: 'Sending the same one again never sends the message twice.' },
            },
            required: ['agent', 'text'],
          }),
          responses: { '201': json({ type: 'object', properties: { id: { type: 'integer' }, reaches: { type: 'array', items: { type: 'object' } }, note: { type: 'string' } }, required: ['id', 'reaches', 'note'] }), '409': error('That `request_id` was used for a different message.'), ...WRITE_ERRORS },
        },
      },
      '/webhooks': {
        get: {
          tags: ['Webhooks'],
          operationId: 'listWebhooks',
          summary: 'List webhook endpoints',
          responses: {
            '200': json({ type: 'object', properties: { webhooks: { type: 'array', items: ref('Webhook') } }, required: ['webhooks'] }),
            ...COMMON_ERRORS,
          },
        },
        post: {
          tags: ['Webhooks'],
          operationId: 'createWebhook',
          summary: 'Add a webhook endpoint',
          description:
            'At most 10 per account. The response is the only time the signing secret is shown. ' +
            'A webhook added with a key sends only while that key works: revoking the key stops it.',
          requestBody: body({
            type: 'object',
            properties: {
              url: { type: 'string', format: 'uri', description: 'An https URL with a public host name.' },
              events: { type: 'array', items: { type: 'string', enum: WEBHOOK_EVENTS }, minItems: 1, description: 'Defaults to every event.' },
              description: { type: 'string', maxLength: 200 },
            },
            required: ['url'],
          }),
          responses: {
            '201': json(
              {
                allOf: [
                  ref('Webhook'),
                  {
                    type: 'object',
                    properties: { secret: { type: 'string', description: 'The `whsec_…` key that signs deliveries. Keep it; it is not shown again.' } },
                    required: ['secret'],
                  },
                ],
              },
              'Added.',
            ),
            ...WRITE_ERRORS,
          },
        },
      },
      '/webhooks/{id}': {
        get: {
          tags: ['Webhooks'],
          operationId: 'getWebhook',
          summary: 'Get a webhook endpoint',
          parameters: [pathParam('id', 'The endpoint’s id (`whk_…`).')],
          responses: { '200': json(ref('Webhook')), '404': error('No endpoint of yours has that id.'), ...COMMON_ERRORS },
        },
        patch: {
          tags: ['Webhooks'],
          operationId: 'updateWebhook',
          summary: 'Change a webhook endpoint, or turn it on or off',
          description: '`enabled: true` turns an endpoint back on after Eavesy turned it off for failing, and clears its failures.',
          parameters: [pathParam('id', 'The endpoint’s id.')],
          requestBody: body({
            type: 'object',
            properties: {
              url: { type: 'string', format: 'uri' },
              events: { type: 'array', items: { type: 'string', enum: WEBHOOK_EVENTS }, minItems: 1 },
              description: { type: 'string', maxLength: 200 },
              enabled: { type: 'boolean' },
            },
          }),
          responses: { '200': json(ref('Webhook')), '404': error('No endpoint of yours has that id.'), ...WRITE_ERRORS },
        },
        delete: {
          tags: ['Webhooks'],
          operationId: 'deleteWebhook',
          summary: 'Remove a webhook endpoint',
          parameters: [pathParam('id', 'The endpoint’s id.')],
          responses: { '204': { description: 'Removed. Deliveries still queued for it are dropped.' }, '404': error('No endpoint of yours has that id.'), ...WRITE_ERRORS },
        },
      },
      '/webhooks/{id}/test': {
        post: {
          tags: ['Webhooks'],
          operationId: 'testWebhook',
          summary: 'Send a test event now',
          description: 'POSTs one `webhook.test` event straight away, without retries, and says how the endpoint answered.',
          parameters: [pathParam('id', 'The endpoint’s id.')],
          responses: {
            '200': json({
              type: 'object',
              properties: {
                delivered: { type: 'boolean' },
                status: { type: ['integer', 'null'], description: 'The HTTP status the endpoint answered with.' },
                error: { type: ['string', 'null'] },
                event_id: { type: 'string' },
              },
              required: ['delivered', 'status', 'error', 'event_id'],
            }),
            '404': error('No endpoint of yours has that id.'),
            ...WRITE_ERRORS,
          },
        },
      },
    },
    webhooks: {
      event: {
        post: {
          summary: 'An event, POSTed to each endpoint that subscribes to it',
          description:
            'Signed as Standard Webhooks (standardwebhooks.com) sign: `webhook-signature` is `v1,` and the base64 HMAC-SHA256 of ' +
            '`{webhook-id}.{webhook-timestamp}.{body}`, keyed with the base64-decoded part of the secret after `whsec_`. ' +
            'Answer with any 2xx within 15 seconds. Anything else is retried 7 times over about 27 hours, with the same `webhook-id`; ' +
            'an endpoint is turned off after 5 events in a row fail every attempt. Events can arrive more than once and out of order.',
          parameters: [
            { name: 'webhook-id', in: 'header', required: true, schema: { type: 'string' }, description: 'The event’s id. Use it to drop repeats.' },
            { name: 'webhook-timestamp', in: 'header', required: true, schema: { type: 'string' }, description: 'Unix seconds when this attempt was signed.' },
            { name: 'webhook-signature', in: 'header', required: true, schema: { type: 'string' } },
          ],
          requestBody: body(ref('WebhookEvent')),
          responses: { '200': { description: 'Received. Any 2xx will do.' } },
        },
      },
    },
    components: {
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', description: 'An Eavesy API key (`nt_…`) or an MCP OAuth access token.' },
      },
      schemas: {
      Said: {
        type: 'object',
        description: 'What a person said, word for word: needed to record a decision, and given with `answer` when the answer is theirs.',
        properties: {
          words: { type: 'string', maxLength: SAID_MAX },
          source: { type: 'string', description: 'Where it was said.' },
          at: { type: 'string', format: 'date-time' },
          by: { type: 'string', readOnly: true },
          recorded_by: { type: 'string', readOnly: true, description: 'The agent that wrote it down. Missing when the person typed it in Eavesy.' },
        },
        required: ['words'],
      },
      TicketLink: {
        type: 'object',
        description: 'The same ticket in another system. A ticket has one, and one ticket has each key.',
        properties: {
          system: { type: 'string', maxLength: 40, description: 'Its short name, always the same.', example: 'linear' },
          key: { type: 'string', maxLength: 200, description: 'The ticket’s id there.', example: 'ENG-12' },
          url: { type: ['string', 'null'], description: 'Its https address.' },
        },
        required: ['system', 'key'],
      },
      Ticket: {
        type: 'object',
        description: 'Reading one adds its text (`brief`), `log`, `subtasks` and what was decided.',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: TASK_KINDS, description: 'Missing for work.' },
          said: ref('Said'),
          replaces: { type: 'string' },
          replaced_by: { type: 'string', description: 'The decision that took its place: this one no longer holds.' },
          title: { type: 'string' },
          status: { type: 'string', enum: ['open', 'working', 'blocked', 'done', 'cancelled'] },
          project: { type: ['string', 'null'] },
          holder: { type: ['string', 'null'], description: 'Who has it.' },
          claimable: { type: 'boolean' },
          created_by: { type: 'string' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          url: { type: 'string' },
          link: ref('TicketLink'),
          brief: { type: 'string' },
          log: {
            type: 'array',
            items: { type: 'object', properties: { seq: { type: 'integer' }, kind: { type: 'string' }, agent: { type: 'string' }, at: { type: 'string', format: 'date-time' }, text: { type: 'string' }, refs: { type: 'array', items: { type: 'object' } } } },
          },
          cursor: { type: 'integer', description: 'Pass it as `after` to read what comes next.' },
          claim_id: { type: 'string', description: 'Only in the answer to whoever claimed it.' },
          existing: { type: 'boolean', description: 'True when opening found the ticket already here.' },
        },
        required: ['id', 'title', 'status', 'created_at', 'updated_at', 'url'],
      },
      LogEntry: {
        type: 'object',
        properties: {
          at: { type: 'string', format: 'date-time' },
          who: { type: 'string' },
          via: { type: 'string', description: 'The key or connection it came through.' },
          did: { type: 'string' },
          note: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
          task: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
          project: { type: 'string' },
          text: { type: 'string' },
          earlier_version: { type: 'integer', description: 'The text before this change is kept under this number.' },
        },
        required: ['at', 'who', 'did', 'project'],
      },
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string', enum: ['invalid_request', 'unauthorized', 'insufficient_scope', 'not_found', 'method_not_allowed', 'conflict', 'rate_limited', 'internal_error'] },
                message: { type: 'string' },
              },
              required: ['code', 'message'],
            },
          },
          required: ['error'],
        },
        Account: {
          type: 'object',
          properties: {
            email: { type: ['string', 'null'] },
            name: { type: ['string', 'null'] },
            connection: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                access: { type: 'array', items: { type: 'string', enum: ['read', 'write'] } },
                kind: { type: 'string', enum: ['token', 'oauth'] },
                created_at: { type: 'string', format: 'date-time' },
                expires_at: { type: ['string', 'null'], format: 'date-time' },
              },
            },
          },
        },
        Project: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            about: { type: 'string' },
            terms: { type: 'array', items: { type: 'string' } },
            people: { type: ['string', 'null'] },
            recordings: { type: 'integer' },
          },
        },
        Item: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: ITEM_KINDS, description: '`meeting` is any recording, not only calls.' },
            title: { type: 'string' },
            excerpt: { type: ['string', 'null'] },
            project: { type: ['string', 'null'] },
            created_at: { type: 'string', format: 'date-time', description: 'When it was recorded or captured.' },
            duration_sec: { type: ['number', 'null'] },
            url: { type: ['string', 'null'], description: 'Where to open it in Eavesy.' },
            summary: { type: 'string', description: 'A recording’s summary, when it says more than the excerpt.' },
            recording_type: { type: 'string', enum: ['meeting', 'voice_note'], description: 'For a recording: a meeting, or a short voice note.' },
            score: { type: 'number', description: 'Search only: 0 to 1, higher is a better match.' },
            matched_in: {
              type: 'array',
              items: { type: 'string' },
              description: 'Search only: where the words were found (title, people, summary, notes, transcript, text, app) or meaning.',
            },
          },
          required: ['id', 'kind', 'title', 'excerpt', 'project', 'created_at', 'duration_sec', 'url'],
        },
        ItemList: {
          type: 'object',
          properties: {
            items: { type: 'array', items: ref('Item') },
            understood: {
              type: 'object',
              description: 'Search only: how `q` was read. `words` are what was looked for; the rest was taken from it as filters.',
              properties: {
                words: { type: 'string' },
                people: { type: 'array', items: { type: 'string' } },
                since: { type: 'string', format: 'date-time' },
                until: { type: 'string', format: 'date-time' },
                kinds: { type: 'array', items: { type: 'string', enum: ITEM_KINDS } },
                recording_type: { type: 'string', enum: ['meeting', 'voice_note'] },
              },
            },
            total: { type: 'integer', description: 'How many items are in range when listing; how many matched, at least, when words were looked for.' },
            by_day: {
              type: 'array',
              description: 'When a time range holds more items than were returned: how many each day.',
              items: { type: 'object', properties: { date: { type: 'string', format: 'date' }, count: { type: 'integer' } }, required: ['date', 'count'] },
            },
            note: { type: 'string', description: 'Set when the results are narrower or wider than asked, with the reason.' },
          },
          required: ['items'],
        },
        ItemDetail: {
          type: 'object',
          description: 'An item in full. The fields beyond `id`, `kind` and `title` depend on the kind.',
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: ITEM_KINDS },
            title: { type: 'string' },
            description: { type: ['string', 'null'], description: 'Recording.' },
            started_at: { type: 'string', format: 'date-time', description: 'Recording.' },
            created_at: { type: 'string', format: 'date-time', description: 'Dictation or capture.' },
            duration_sec: { type: ['number', 'null'] },
            summary: {
              description: 'Recording: the summary, or your own Markdown if you replaced it.',
              oneOf: [{ type: 'null' }, { type: 'string' }, ref('Summary')],
            },
            notes: { type: ['string', 'null'], description: 'Recording: what you wrote about it yourself.' },
            project: { type: ['string', 'null'] },
            transcript: { type: ['string', 'null'] },
            text: { type: ['string', 'null'], description: 'Dictation, note or capture: its text.' },
            content_type: { type: 'string', description: 'Capture.' },
            bytes: { type: 'integer', description: 'Capture.' },
            url: { type: ['string', 'null'] },
          },
          required: ['id', 'kind', 'title'],
          additionalProperties: true,
        },
        Summary: {
          type: 'object',
          properties: {
            tldr: { type: 'string' },
            decisions: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' } } } },
            action_items: { type: 'array', items: { type: 'object' } },
            follow_ups: { type: 'array', items: { type: 'object' } },
            open_questions: { type: 'array', items: { type: 'object' } },
            topics: { type: 'array', items: {} },
            mentions: { type: 'array', items: {} },
          },
        },
        ActionItem: {
          type: 'object',
          properties: {
            index: { type: 'integer', description: 'Its place in the recording’s list; the update takes it.' },
            text: { type: 'string' },
            owner: { type: 'string' },
            due: { type: 'string' },
            completed: { type: 'boolean' },
            meeting_id: { type: 'string' },
            meeting_title: { type: 'string' },
            meeting_date: { type: 'string', description: 'When the recording started (ISO 8601).' },
            project: { type: ['string', 'null'] },
          },
          required: ['index', 'text', 'completed', 'meeting_id', 'meeting_title', 'meeting_date', 'project'],
        },
        ActionItemUpdate: {
          type: 'object',
          properties: {
            meeting_id: { type: 'string' },
            index: { type: 'integer' },
            text: { type: 'string' },
            owner: { type: 'string' },
            due: { type: 'string' },
            completed: { type: 'boolean' },
          },
          required: ['meeting_id', 'index', 'text', 'completed'],
        },
        Webhook: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            url: { type: 'string' },
            description: { type: 'string' },
            events: { type: 'array', items: { type: 'string', enum: WEBHOOK_EVENTS } },
            enabled: { type: 'boolean' },
            disabled_reason: { type: ['string', 'null'] },
            created_at: { type: 'string', format: 'date-time' },
            last_attempt_at: { type: ['string', 'null'], format: 'date-time' },
            last_success_at: { type: ['string', 'null'], format: 'date-time' },
            last_status: { type: ['integer', 'null'] },
            last_error: { type: ['string', 'null'] },
            created_by_key_id: {
              type: ['string', 'null'],
              description: 'The key that added it over the API. It sends only while that key works; null when added in Eavesy settings.',
            },
          },
          required: ['id', 'url', 'description', 'events', 'enabled', 'disabled_reason', 'created_at', 'last_attempt_at', 'last_success_at', 'last_status', 'last_error', 'created_by_key_id'],
        },
        WebhookEvent: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Also sent as `webhook-id`.' },
            type: {
              type: 'string',
              enum: [...WEBHOOK_EVENTS, 'webhook.test'],
              description:
                '`recording.completed`: a recording finished processing (its summary is ready if it has one). ' +
                '`dictation.created`: a dictation was saved. `capture.created`: a note, screenshot, image, video or audio capture was saved. ' +
                '`ticket.opened`, `ticket.commented`, `ticket.updated` (claimed, progress, blocked, handed on, reopened) and `ticket.closed`: a ticket changed. ' +
                'A key’s own changes are not sent to webhooks added with that key. ' +
                '`webhook.test`: sent only by the test call.',
            },
            timestamp: { type: 'string', format: 'date-time' },
            data: {
              type: 'object',
              description: 'The item, as listed. Get the rest from /items/{id}. A test event carries `endpoint_id` and `message` instead.',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string', enum: [...ITEM_KINDS, 'ticket'] },
                title: { type: 'string' },
                created_at: { type: 'string', format: 'date-time' },
                url: { type: ['string', 'null'] },
                status: { type: 'string', description: 'Tickets only: its status after the change.' },
                change: { type: 'string', description: 'Tickets only: `created`, `claimed`, `note`, `progress`, `blocked`, `handoff`, `released`, `done`, `cancelled` or `reopened`.' },
                text: { type: 'string', description: 'Tickets only: what was written, or the whole text of a new one.' },
                link: { anyOf: [ref('TicketLink'), { type: 'null' }], description: 'Tickets only.' },
                by: { type: 'object', description: 'Tickets only: who made the change. `key` is null for a person in Eavesy.', properties: { agent: { type: 'string' }, key: { type: ['string', 'null'] }, key_id: { type: ['string', 'null'] } } },
              },
            },
          },
          required: ['id', 'type', 'timestamp', 'data'],
        },
      },
    },
  };
}
