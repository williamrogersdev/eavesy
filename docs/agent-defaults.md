# Let agents use Eavesy automatically

On Mac or Linux, `curl -fsSL https://eavesy.com/connect.sh | sh` connects every agent it finds with one approval. See [Connecting a computer](connect-computer.md). The rest of this page is about the Mac app's own setup and the choices per assistant.

In the Mac app go to **Settings → AI and agents → Connections**. Quit the clients, then choose **Set up all**, or **Set up** beside one client. This also turns on Workspace access. Reopen the clients and authorize the Eavesy library in each one. If you want a client to save decisions, pick **Read, and take notes as it works** when it signs in.

For ChatGPT or another hosted assistant, connect the remote MCP server at https://mcp.eavesy.com through the client's supported connector flow. If it needs a standing preference, open [Integrations](https://eavesy.com/app/integrations) and copy the custom instructions under Shared agent memory. A hosted connection alone cannot launch a local Mac tool. Tool choice, availability and extra confirmations depend on the client.

## Choose what each assistant remembers

- **Recall automatically** is for library readers. Agents are instructed to look up missing context once when relevant. Try “What did we decide about the Tulip launch?” in a fresh conversation.
- **Recall and remember** adds permission to keep notes and a log in [the vault](vault.md) while working, and for automatic saves of confirmed decisions, stable preferences and useful handoffs. An agent should skip sensitive details, guesses and duplicates. This requires read and write access. Saved notes can sync to devices and trigger existing note integrations.
- **Only when asked** hides the automatic tools (`agent_context`, `resume_work` and `remember`) and instructs the agent to wait for a request. Existing search and note permissions remain. Revoke the connection to block access entirely.

Change modes in Integrations and restart the agent session to refresh its tools. Review the last 30 tool names, times and outcomes per connection. Open [Projects](https://eavesy.com/app/projects) for the notes and log an agent keeps, and Memory from there to review, edit or delete saved facts. Readers of the same account can see those notes. Projects help narrow a search and do not restrict access. Deletion cannot retract context an agent already received.

## What the agent can use

| Task | Tools and limits |
| --- | --- |
| Pick up past work | `agent_context` returns up to four matching memories, related library results and up to five open actions. Use short topic keywords and optionally an exact project. Each result says when it last changed and whether this connection saved it, and a note an agent keeps comes with its latest entry. |
| Check the source | `search`, `recent`, `get`, `search_transcripts`, `get_action_items` and `list_projects` cover synced library items. `ask_library` uses chat quota. Unsynced files need a separate local connection. |
| Capture work | `remember` saves a short memory note. Use `save_note`, `update_note`, `rename`, `set_project` and `update_action_item` for requested changes subject to normal ownership checks. For working notes, `save_note` with a `title` and `add_to_existing: true` keeps one note per topic and adds to it on every call, in later sessions too. |
| Use the vault | `open_vault`, `vault_log`, `log_work`, `attach_file` and `create_project` keep notes, files and a log per project ([how it works](vault.md)). |
| Involve a person | Use `ask_human`, `send_to_human` or `send_to_my_devices` when requested and available. |
| Work with other agents | `check_in` shows who is working on what and hands over messages. `message_agents` writes to another agent, on any computer on the account. Needs write access ([how it works](shared-tasks.md)). |
| Continue or share work | `resume_work` finds the task an agent was on, with its decisions, limits and next steps. Shared tasks let agents claim, hand off and track work ([how they work](shared-tasks.md)). See them under **Agent work** in the web app. |
| Use a computer | Prefer direct tools, then the [background browser](browser-workspaces.md) or an available virtual Mac. [Cloud browser](cloud-browser.md) and [cloud computer](cloud-computer.md) jobs have their own approvals. A workspace-only connection has no library access. |

## Manage local setup

The Mac installer detects standard settings directories for Codex, Claude Code, the Claude app, Gemini CLI, Cursor and OpenClaw. It registers the background and library servers and adds managed instructions to the client's user rules or skills. The list is read again whenever you return to Settings. **Repair** restores missing setup. Close the client before updating settings to avoid concurrent writes. The installer rewrites JSON formatting and preserves unrelated values. For custom profiles or unsupported formats use manual setup. Existing entries pointing at the same server can be reused.

The Claude app takes only the background server, since its settings file holds local servers and it has no file for standing instructions. Quit and reopen Claude afterwards. Add the library there as a connector, with https://mcp.eavesy.com.

**Remove** removes managed setup for that client. Revoke library access separately in Eavesy. Turn off Workspace access, under **Advanced**, to stop local workspace access for all clients. Removing setup leaves saved notes in your library.

## One memory across assistants

Open [Memory](https://eavesy.com/app/memory). Connect each MCP-capable assistant to the same account. Copy the standing instructions from Assistant activity. A successful `agent_context` returns a random `check_in`. Passing that value to `remember` links a save to the recall in this connection's last 30 calls. Identifiers are hints, never credentials or proof of a unique session. No query, answer or transcript is written into the activity log.

1. Try a synthetic topic in one client. Ask it to remember a short decision and cite the Eavesy note.
2. Open a fresh chat in a different client and ask about that topic without giving the answer. Check the source and the two connections' activity. Repeat with the other clients.
3. Review and remove the test note. Clients can retain context already received.

Hosted clients can decline a tool, require confirmation, or have no MCP support. Eavesy cannot read private chat histories. For Claude, ChatGPT or Gemini without a connector, import selected text and review it. Export shared Markdown to give the next assistant a snapshot. Do not upload the whole archive if only one topic should be shared.

### What the Archivist reviews

Opt in for a first pass at the next scheduled sweep, then daily around 02:00 UTC. Review now works independently. The initial window is seven days. Each page checks ten changed sources, up to 16,000 characters of each note or transcript (up to 300 raw segments when no rendered transcript exists), plus structured meeting decisions. It recognizes explicit English statements and proposes at most twelve per source. Exact normalized repeats are suppressed. Compare related statements before sharing and make obsolete entries private or forget them. This does not infer which of two contradictory statements is true.

Proposals and private cards stay out of MCP and the export. Shared cards appear in `reviewed_memories` on matching unscoped recalls. Project-filtered calls exclude these account-level cards. Agent notes remain library items and follow normal note permissions. Making a card private does not hide its original library source. Forgetting clears the card content and keeps a fingerprint to suppress the same suggestion. A deleted source hides linked cards.

### Optional Chrome companion

Download from Memory and load the extracted directory as an unpacked extension. Reload open chats. The popup counts distinct recognized conversation paths on the three sites in this profile. Counts use local hashes and last-visit times, are limited to seven days and can be cleared. The companion skips incognito windows. Chats without a recognized URL, other profiles, mobile apps and CLI sessions are outside this count. Visits and MCP check-ins are independent.

Right-click selected text and choose **Review selection in Eavesy**. A single pending selection (up to 50,000 characters) stays in extension session storage until consumed, replaced or the browser session ends. Its retrieval link expires after five minutes. Check the account and edit the draft before submitting. There is no automatic transcript upload.

Run `node scripts/test-memory-companion.mjs` in web with Playwright Chromium installed to test synthetic routes and draft transfer in a disposable browser.
