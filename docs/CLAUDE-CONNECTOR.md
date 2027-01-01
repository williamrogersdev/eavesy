# The Claude connector and plugin

Eavesy reaches Claude two ways, and both use the same hosted MCP server
(`workers/mcp`, `https://mcp.eavesy.com`):

- **Connector**: a person adds the URL in Claude (Settings → Connectors) or
  finds Eavesy in the Connectors Directory. Works in claude.ai, Claude
  Desktop, mobile and Claude Code.
- **Plugin** (`plugins/eavesy`): the same server plus skills and commands,
  for Claude Code and the desktop app. Listed in the plugin directory.

This page is what the server promises, how to check it, and what is left to
do to list both. The user-facing guide is
`web/src/content/docs/connect-mcp.mdx`.

## What the server promises

These are the rules the tools were audited against in December 2026. Keep
them when adding a tool; `web/test/workers/mcp.test.ts` checks most of them.

| Rule | Why |
|---|---|
| One tool per job. An older name that still answers is marked `legacy` and left out of `tools/list`. | Two tools that do the same thing make a model pick at random. |
| Every tool has a `title`, and `readOnlyHint: true` or an explicit `destructiveHint`. | The directory rejects tools without them, and clients use them to decide when to ask. |
| A description says what the tool does, when to use it over its neighbour, what comes back, and what to call next. It never tells the model to do something unrelated. | The description is all a model knows about a tool. |
| A failed call is a result with `isError: true` and a message that says what was wrong and what to do. Only an unknown tool name is a JSON-RPC error. | The model can read a result and correct itself. A protocol error usually ends the turn. |
| No result is unbounded. Lists take `limit`; `get` pages long text (`offset`, `max_chars`, 40,000 characters by default) and says where the next page starts. | Claude Code cuts a result off at 25,000 tokens, and a two-hour transcript is several times that. |
| Result text is compact JSON. Tools with a fixed shape also declare `outputSchema` and return `structuredContent`. | Indentation costs tokens. |
| Search degrades, it doesn't fail: when search by meaning is over quota or down, word matches come back with a `note`. | An agent with some results can carry on. |
| `search` takes the user's own words. The server reads the time, the kind and the person out of the query and says how it read them in `understood`; a result carries the recording's summary. See [SEARCH.md](SEARCH.md). | "Meetings last week" used to match the words "meetings" and "week". A model should not have to turn a question into filters, or call `get` on ten items to see what they are. |
| Nothing deletes library data, and every write is behind the `write` scope the user grants on the consent page. | |
| A message with no `id` gets 202. A GET that asks for an event stream gets 405. Responses carry CORS headers and `OPTIONS` answers without a token. | The Streamable HTTP rules. A 200 on the GET makes clients wait for a stream that never comes. |

## The tools

Listed (31): `search`, `recent`, `get`, `search_transcripts`, `ask_library`,
`get_action_items`, `list_projects`, `get_account_info`, `send_to_human`,
`ask_human`, `report_feedback`, `sign_out`, with Mac access `mac_check`, `mac_propose`,
`mac_status`, `mac_wait`, `mac_look`, `mac_scroll`, `mac_act`, `mac_picture`, `mac_click`, `mac_key`, `mac_point`
and `mac_stop`, and with write access
`send_to_my_devices`, `save_note`, `update_note`, `update_action_item`, `set_project`, `share_project`,
`rename`.

`search` and `recent` take two optional arguments beyond the filters they
always had: `recording_type` (`meeting` or `voice_note`) and, on `search`,
`timezone`. Their results add `summary`, `recording_type`, `matched_in`,
`understood`, `total` and `by_day`. All of it is additive.

`ask_library` writes its answer with Workers AI on Eavesy's own account
(`docs/ARCHITECTURE.md`, "AI models") and counts against the user's daily chat
quota. When the day's quota is spent, or the model does not respond, it fails
with a message that says so and points at `search_transcripts`, which needs no
answer model and keeps working; a failed call is not counted.

Still answering but unlisted: `search_library` (now `search_transcripts`),
`search_meetings`, `get_meeting`, `recent_meetings`, `search_dictations`.

## Checking it

```bash
cd web && bunx vitest run --config vitest.workers.config.ts test/workers/mcp.test.ts test/workers/mcp-oauth.test.ts
claude plugin validate ./plugins/eavesy --strict
claude plugin validate .
```

Against the deployed server, with the MCP Inspector
(`npx @modelcontextprotocol/inspector`, transport Streamable HTTP, URL
`https://mcp.eavesy.com`): connect through OAuth, list the tools, and call
each one once. Then add it to claude.ai as a custom connector and run the
three example prompts below. Anthropic asks that every tool has been run
this way before a submission.

## Listing it

Both listings are submitted by a person, signed in to Claude, at
<https://claude.ai/directory/manage> (**Submit new**). Pull requests to
`anthropics/claude-plugins-official` are not how third-party plugins get in.
Submit the connector as well as the plugin: a plugin that points at a server
doesn't list the server.

### Ready

- [x] HTTPS, Streamable HTTP, OAuth 2.0 with PKCE (S256), dynamic client
      registration and client ID metadata documents (a `client_id` that is
      the `https` URL of the client's own document, fetched once a day; see
      `resolveClient` in `web/src/server/mcp-oauth.ts`), refresh-token rotation, RFC 9728 and RFC 8414 metadata,
      401 with `WWW-Authenticate`.
- [x] Any `https` redirect URI and loopback on any port, so
      `https://claude.ai/api/mcp/auth_callback` and Claude Code both work.
- [x] Tool titles and hints, names under 64 characters, bounded results,
      actionable errors.
- [x] No tool mixes reading and writing, moves money, or generates media.
- [x] Privacy policy (`/privacy`), terms (`/terms`), public docs
      (`/docs/connect-mcp`), support contact (`/contact`).
- [x] Plugin: `plugin.json` with icon, privacy, terms, docs and support
      URLs; README; Apache-2.0 licence; passes `claude plugin validate
      --strict`; public repository.

### Submitted

Both were submitted for review on 2026-12-05 from the Claude organization
that owns the listing (track them at <https://claude.ai/directory/manage>):

- **Connector** `eavesy`: `https://mcp.eavesy.com`, sign-in always required,
  OAuth with a client ID metadata document, 18 tools, read and write.
  Categories Productivity and Communication.
- **Plugin** `plugins/eavesy`, following `main`, auto-publish on.

Adding the server in Claude as a custom connector is what found that
Claude's own client (`https://claude.ai/oauth/mcp-oauth-client-metadata`)
was refused: connect that way again after any change to the OAuth code.

### Still open

- [x] **A test account** with sample recordings, notes and action items, for
      Anthropic's reviewer. It is the user "Maya Reviewer" in Clerk, made on
      2026-12-06 with no password: set one in the Clerk dashboard when a
      reviewer asks, and send it by email, never through the portal. New
      devices are also asked for an emailed code (Clerk's device trust), which
      goes to the account's address, so expect to pass one on.
      It holds the sample library in `scripts/sample-library`: four short
      recordings of a made-up bike shop (three meetings and a customer call)
      and the two notes in `notes.md`, written so that search and action
      items have something to find. To rebuild it, run
      `python3 scripts/sample-library/make.py` on a Mac and record or upload
      the WAV files as that user, or upload them at `/app/import`. All of
      them carry the day they were loaded, so a question about "last week"
      has nothing older to find.
- [ ] **Check the firewall**: Anthropic's connector docs
      (claude.com/docs/connectors/building/authentication, read 2026-12-05;
      confirm the values there) say the OAuth endpoints must answer its
      servers (`160.79.104.0/21`) within 10 seconds. A Cloudflare WAF or bot
      rule on `mcp.eavesy.com` that challenges them breaks connecting.
- [ ] **Run the three example prompts** in Claude with the connector, on an
      account with recordings. Every tool was run against the deployed
      server with a script, not through the MCP Inspector, so the
      submission's "self-tested" box was left unticked.
- [ ] Turn off tokens in the URL path (`MCP_ALLOW_PATH_TOKENS=false`) once
      no connection still uses one. The directory wants credentials in
      headers only; the logs show `mcp token sent in URL path` when one is used.

### Later

- **The 2026-07-28 MCP revision**, which is stateless (`server/discover`,
  no `initialize`). Claude still sends `initialize`, and the server answers
  the 2025 revisions only: a request with a newer `MCP-Protocol-Version`
  header gets a 400. Read the revision itself before building this; it was
  not checked line by line for this audit.
- Tell Anthropic when tools are added or change what they do: a listed
  connector is reviewed again after a material change.
