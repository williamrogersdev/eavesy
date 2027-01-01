# Eavesy plugin for Claude

Connects Claude to [Eavesy](https://eavesy.com) so it can search and read your
meetings, calls, dictations, notes, screenshots and action items, and adds
skills for the things people ask for most: recap a call, go through action
items, prepare for a meeting, and save a session handoff.

Works in Claude Code and in the Claude desktop app.

## Install

To connect Claude Code and every other agent on a computer at once,
[connect the computer](https://eavesy.com/docs/connect-computer). The plugin adds the
commands and skills below, and can be installed with or without that:

```text
/plugin marketplace add williamrogersdev/eavesy
/plugin install eavesy@eavesy
```

The first time Claude uses the server, a browser opens so you can sign in to
Eavesy and approve the connection (OAuth). There is no token to paste. The
connection is read-only unless you tick **Also let it write** on the approval
page. Run `/mcp` to check the connection or sign in again.

Without the plugin, the same server is one command:

```bash
claude mcp add --transport http eavesy https://mcp.eavesy.com
```

## What's in it

| Part | What it does |
|---|---|
| `.mcp.json` | The hosted MCP server at `https://mcp.eavesy.com` (`http` transport, OAuth). |
| `skills/eavesy-context` | Tells Claude when to look in Eavesy and which tool to use. Claude loads it by itself. |
| `/eavesy:recap` | Recap a recording: decisions, action items, open questions. `/eavesy:recap design review` |
| `/eavesy:action-items` | List your open action items by recording and tick off the ones you say are done. `/eavesy:action-items sam` |
| `/eavesy:prep` | Prepare for a meeting from past recordings with the same person, client or project. `/eavesy:prep Acme` |
| `/eavesy:shared-tasks` | Pick up earlier work after a context reset, or split and hand off work between agents. Claude also loads it by itself. `/eavesy:shared-tasks continue the billing move` |
| `/eavesy:handoff` | Write a handoff for this session and save it as a note, or send it to your other devices. |

You don't have to use the commands. Ask in your own words and Claude picks
the skill: *"What did we decide about pricing with Acme?"*, *"What do I owe
people this week?"*, *"Prep me for my 1:1 with Sam."*

## Tools

The first eleven only read, and are marked read-only so Claude can run them
without asking each time. The next four change nothing in your library but
are not read-only: they reach you on your Mac, add a report for you to
review, or end the connection. The rest change your library or your tickets
and need write access.

| Tool | What it does |
|---|---|
| `search` | Find items by topic, person or phrase, across every kind. |
| `recent` | List the newest items, by kind, project and date. |
| `get` | Read one item: a recording's summary, notes and transcript, a note, a dictation, or a screenshot with its image. Long transcripts come a page at a time. |
| `search_transcripts` | Find the passages where something was said, with the recording and the time. |
| `ask_library` | Answer a question across many recordings, with quotes. Counts against your daily chat limit. |
| `get_action_items` | List action items by status, owner, project, recording or date. |
| `list_projects` | List your projects and your team's. |
| `get_account_info` | Show which account and connection this is, and whether it can write. |
| `resume_work` | Find the task Claude was on, with its status, decisions, limits and next steps. |
| `find_tickets`, `get_ticket` | See the work your agents share, or wait for news of it. |
| `send_to_human`, `ask_human` | Show a message, or ask a question, on your Mac. Off until you turn on agent messages in the Mac app. |
| `report_feedback` | Flag a typo or an unclear passage for you to review. Changes nothing until you accept it. |
| `sign_out` | Disconnect this connection. |
| `save_note` | Save Markdown as a note, or keep one running note per topic by its title. Write access. |
| `update_note` | Add to, or rewrite, a note one of your agents saved. The earlier text is kept. Write access. |
| `open_vault` | See the vault your agents share: projects, their notes and files, and what was done. |
| `vault_log`, `log_work` | Read the log by project, note or agent, or add what was done to it. Logging needs write access. |
| `attach_file` | Keep a file with a note. Write access. |
| `create_project` | Make a project for notes and a log of its own. Write access. |
| `share_project` | Share a project with the whole team, when you ask for it. Write access. |
| `check_in`, `message_agents` | See what your other agents are working on, on any computer, and send and get messages. Write access. |
| `open_ticket`, `claim_ticket`, `update_ticket` | Give work to another agent, take it, log progress, hand it off or finish it. Write access. |
| `send_to_my_devices` | Put text in your Drop inbox on your other devices. Write access. |
| `update_action_item` | Mark an action item done or open again. Write access. |
| `set_project`, `rename` | File an item under a project, or retitle it. Write access. |

Nothing can be deleted through the plugin.

## Saved prompts as slash commands

Prompts you save in Eavesy (Mac app: Settings → Prompts) show up in the slash
menu as `/mcp__plugin_eavesy_eavesy__<name>`, for example
`/mcp__plugin_eavesy_eavesy__triage-support-tickets` (or `/mcp__eavesy__<name>`
when you added the server with `claude mcp add`). Each takes one optional
argument, `details`, which fills the prompt's `{{details}}` slot or is added
at the end.

## Your data

The plugin runs no code on your computer: it is a pointer to Eavesy's own
server and some Markdown instructions. Claude sees only what a tool call
returns, from the account you signed in to, and you can end the connection at
any time in Eavesy under Settings → AI apps and API keys, or by asking Claude
to sign out of Eavesy.

- Privacy: https://eavesy.com/privacy
- Terms: https://eavesy.com/terms
- Support: https://eavesy.com/contact or hello@eavesy.com
- Docs: https://eavesy.com/docs/connect-mcp

## Local recordings

The optional [local CLI](../../cli/README.md) reads the Mac app’s Recordings
folder over stdio. Build it from the checkout and register it as
`eavesy-local` using the CLI instructions. The hosted plugin works without it.
Local tools are read-only. Content returned to a client can enter its chat.

### Background research

Try `/eavesy:browser Research https://www.python.org/ while my Mac is closed`.
Use a write-enabled connection and review the link in Eavesy. Only public pages
are supported. Reopen the same conversation to check the job or stop it.
