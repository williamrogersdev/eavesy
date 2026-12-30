---
name: handoff
description: Draft a session handoff and save it to Eavesy or send it to the user's devices on request.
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
     If the user wants it added to a note you saved earlier (`search` or
     `recent` with `kinds: ["note"]`; yours have `saved_by_this_connection`
     true), use `update_note` on that note. For a running handoff log, use
     `save_note` with the same `title` and `add_to_existing: true` each time.
     Otherwise save a new one.
   - To pick up on another computer now: `send_to_my_devices` with the same
     text and `title`. Drops are kept for 7 days.
   - For an agent at work now, on this or another computer: `message_agents`,
     with `to` set to its name or computer. Link a longer handoff with `refs`.
   - For another agent, or a later session, to carry on the work: a shared task
     (`create_shared_task`, or `update_shared_task` with `handoff` on the one
     you hold), with `decisions`, `constraints` and `next_steps` filled in.
     The next agent finds it with `resume_work`.
   - If no destination was requested, leave the draft in chat and ask where it should go.
3. Tell the user where it went: the note's title, or that it is in their
   Drop inbox.

These tools need write access. If the call is refused as read-only, show the
handoff in the chat instead and tell the user they can grant write access by
connecting Eavesy again.
