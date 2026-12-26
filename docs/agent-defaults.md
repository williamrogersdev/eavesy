# Let agents use Eavesy automatically

In the Mac app go to **Settings → AI and agents → Connections**. Quit the clients, then choose **Set up all**, or **Set up** beside one client. This also turns on Workspace access. Reopen the clients and authorize the Eavesy library in each one. If you want a client to save decisions, give it write access and select **Recall and remember**.

For ChatGPT or another hosted assistant, connect the remote MCP server at https://mcp.eavesy.com through the client's supported connector flow. If it needs a standing preference, open [Integrations](https://eavesy.com/app/integrations) and copy the custom instructions under Shared agent memory. A hosted connection alone cannot launch a local Mac tool. Tool choice, availability and extra confirmations depend on the client.

## Choose what each assistant remembers

- **Recall automatically** is the default for library readers. Agents are instructed to look up missing context once when relevant. Try “What did we decide about the Tulip launch?” in a fresh conversation.
- **Recall and remember** adds permission for automatic saves of confirmed decisions, stable preferences and useful handoffs. An agent should skip sensitive details, guesses and duplicates. This requires read and write access. Saved notes can sync to devices and trigger existing note integrations.
- **Only when asked** hides the automatic tools (`agent_context`, `resume_work` and `remember`) and instructs the agent to wait for a request. Existing search and note permissions remain. Revoke the connection to block access entirely.

Change modes in Integrations and restart the agent session to refresh its tools. Review the last 30 tool names, times and outcomes per connection. Search notes for “Memory” to review, edit or delete saved facts. Readers of the same account can see those notes. Projects help narrow a search and do not restrict access. Deletion cannot retract context an agent already received.

## What the agent can use

| Task | Tools and limits |
| --- | --- |
| Pick up past work | `agent_context` returns up to four matching memories, related library results and up to five open actions. Use short topic keywords and optionally an exact project. Each result says when it last changed and whether this connection saved it, and a note an agent keeps comes with its latest entry. |
| Check the source | `search`, `recent`, `get`, `search_transcripts`, `get_action_items` and `list_projects` cover synced library items. `ask_library` uses chat quota. Unsynced files need a separate local connection. |
| Capture work | `remember` saves a short memory note. Use `save_note`, `update_note`, `rename`, `set_project` and `update_action_item` for requested changes subject to normal ownership checks. For working notes, `save_note` with a `title` and `add_to_existing: true` keeps one note per topic and adds to it on every call, in later sessions too. |
| Involve a person | Use `ask_human`, `send_to_human` or `send_to_my_devices` when requested and available. |
| Continue or share work | `resume_work` finds the task an agent was on, with its decisions, limits and next steps. Shared tasks let agents claim, hand off and track work ([how they work](shared-tasks.md)). See them under **Agent work** in the web app. |
| Use a computer | Prefer direct tools, then the [background browser](browser-workspaces.md) or an available virtual Mac. [Cloud browser](cloud-browser.md) and [cloud computer](cloud-computer.md) jobs have their own approvals. A workspace-only connection has no library access. |

## Manage local setup

The Mac installer detects standard settings directories for Codex, Claude Code, the Claude app, Gemini CLI, Cursor and OpenClaw. It registers the background and library servers and adds managed instructions to the client's user rules or skills. The list is read again whenever you return to Settings. **Repair** restores missing setup. Close the client before updating settings to avoid concurrent writes. The installer rewrites JSON formatting and preserves unrelated values. For custom profiles or unsupported formats use manual setup. Existing entries pointing at the same server can be reused.

The Claude app takes only the background server, since its settings file holds local servers and it has no file for standing instructions. Quit and reopen Claude afterwards. Add the library there as a connector, with https://mcp.eavesy.com.

**Remove** removes managed setup for that client. Revoke library access separately in Eavesy. Turn off Workspace access, under **Advanced**, to stop local workspace access for all clients. Removing setup leaves saved notes in your library.
