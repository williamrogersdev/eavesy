---
name: handoff
description: Write a handoff for the current session and keep it in Eavesy, as a note in the user's library or as a drop on their other devices. Use when the user says "save a handoff", "send this to my other computer", "keep this plan in Eavesy", "write up where we got to" or runs /eavesy:handoff.
argument-hint: "[what to hand off, and where: note or devices]"
disable-model-invocation: true
---

# Session handoff

What the user asked for: $ARGUMENTS

1. Write the handoff in Markdown, for someone (or a new session) starting
   cold:
   - **Goal**: what this session set out to do.
   - **State**: what is done, with file paths, branch and PR links.
   - **Decisions**: what was chosen and why, in a line each.
   - **Next steps**: in order, each one specific enough to start on.
   - **Open questions** for the user.

   Leave out secrets, tokens and anything from `.env` files.
2. Choose where it goes, from what the user said:
   - To keep and find again later: `save_note` on the `eavesy` MCP server,
     with a `title` like `Handoff: <task> (<date>)` and a `project` when the
     work belongs to one of theirs (`list_projects`).
   - To pick up on another computer now: `send_to_my_devices` with the same
     text and `title`. Drops are kept for 7 days.
   - They didn't say: `save_note`.
3. Tell the user where it went: the note's title, or that it is in their
   Drop inbox.

Both tools need write access. If the call is refused as read-only, show the
handoff in the chat instead and tell the user they can grant write access by
connecting Eavesy again.
