---
name: prep
description: Prepare for an upcoming call using past Eavesy recordings, notes and open commitments for a person or project.
argument-hint: "<a person, client or project>"
---

# Prepare for a meeting

Who or what the meeting is about: $ARGUMENTS

If that is empty, ask who or what the meeting is about before calling
anything.

1. Find the history with the `eavesy` MCP server.
   - For a known project use `recent` with that project. Use `list_projects`
     only to resolve a name or when project background is needed.
   - For a person or topic use `search` with the name. In either case use
     `kinds: ["meeting", "note"]` and `limit: 5`. Keep up to three relevant items.
2. Read the selected items with `get` and `include_transcript: false`.
   Run independent reads together when possible. Reuse summaries already available.
3. Call `get_action_items` with `status: "open"` and the `project`, or with
   `meeting_id` for the relevant recording. Use `owner` only when asked
   about one person's tasks. Keep commitments from both sides in the brief.
4. Write the brief, shortest first:
   - **Last time** (title, date): the decisions, in a line each.
   - **Still open**: unanswered questions and follow-ups, oldest first.
   - **Owed by the user** and **owed to the user**, from the action items.
   - **Worth raising**: at most three points that follow from the above.
   - The recordings used, with dates and links.

Use only what the recordings and notes say, and say so when there is no
history. For one exact quote, `search_transcripts`. For a question that
spans many recordings, `ask_library`, which counts against the user's daily
AI quota, so use it once at most.
