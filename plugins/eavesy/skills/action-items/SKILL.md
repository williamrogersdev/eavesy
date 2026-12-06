---
name: action-items
description: Review the user's open action items from their Eavesy recordings, grouped by recording, and tick off the ones they say are done. Use when the user asks "what are my action items", "what do I owe people", "what did I promise Sam", "mark that done" or runs /eavesy:action-items.
argument-hint: "[an owner, a project, or a date like 2026-10-01]"
---

# Action items

Filter the user gave, if any: $ARGUMENTS

1. Call `get_action_items` on the `eavesy` MCP server with `status: "open"`.
   Turn the filter into arguments: a person's name is `owner` (a part of the
   name is enough), a project is `project` (names come from `list_projects`),
   a date is `since`.
2. Show the items grouped by recording, newest first: the recording's title
   and date, then each item with its owner and due date. Put overdue items
   first inside a group and say they are overdue.
3. If `truncated` is true, say that there are more and offer to narrow by
   owner, project or date.
4. When the user says one is done, call `update_action_item` with the item's
   `meeting_id`, `index` and `text` exactly as `get_action_items` returned
   them, and `completed: true`. Only tick off what the user named. If the
   call is refused because the list changed, read the list again and retry
   once.
5. If ticking off is refused as read-only, tell the user the connection has
   no write access and that they can grant it by connecting Eavesy again.

To see what a task was about, `get` the recording with
`include_transcript: false`, or `search_transcripts` for the moment it came
up.
