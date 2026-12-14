---
name: recap
description: Summarize an Eavesy meeting, call or recording with decisions, owners and open questions.
argument-hint: "[which meeting: a title, a person, a date, or nothing for the latest]"
---

# Recap a recording

Recap the recording the user means: $ARGUMENTS

1. Find it with the `eavesy` MCP server.
   - Reuse the recording ID if already identified.
   - For a call or meeting set `recording_type: "meeting"` to exclude voice notes.
   - Nothing named: `recent` with `kinds: ["meeting"]` and `limit: 1`.
   - A date or "yesterday": `recent` with `kinds: ["meeting"]` and
     `since`/`until`.
   - A title, person or topic: `search` with those words and
     `kinds: ["meeting"]`.
   - Several good matches: list them (title, date, length) and ask which
     one. Don't guess between two calls on the same day.
2. Read it with `get` and `include_transcript: false`. The summary and the
   user's own notes are the source.
3. Go to the transcript only for something the summary leaves out or the
   user asks to have quoted: `search_transcripts`, with the query starting
   `recording titled` and the exact title in double quotes, like
   `recording titled "Design review" rollout date`. Verify the returned meeting ID before quoting.
4. Write the recap:
   - One line: title, date, length, and who spoke if the summary says.
   - **Decisions**, each in one sentence.
   - **Action items**, with owner and due date where given.
   - **Open questions** and follow-ups.
   - A link to the recording (`url`).

Keep to what the recording says. If the summary is missing (the recording is
still being processed, or was too short), say so and offer the transcript
instead. Don't save or change anything unless the user asks.
