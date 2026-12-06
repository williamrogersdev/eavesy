# Search

One search answers every surface: the MCP server's `search` and `recent`, the
REST API's `/v1/search` and `/v1/items`, the web app's search page
(`/api/search`), and the assistant's library search, which is also what Ask
on the iPhone uses. The code is `web/src/server/search/`:

- `query.ts` reads a question: the time, the kind and the people named in it,
  and the words that are left to look for. No model is involved.
- `library.ts` runs it: `searchItems(db, request)` returns the items, how the
  question was read, and a note when the answer is partial.

## What a question can say

| In the question | What it does | Example |
|---|---|---|
| A time | Limits the range. Weeks start on Monday. | "last week", "yesterday", "in November", "3 days ago", "on Tuesday", "2026-11-01 to 2026-11-15" |
| A kind | Limits what is searched. | "meetings", "calls", "voice recordings", "dictations", "screenshots", "notes" |
| `with <Name>` | The name must be on the item: a speaker, a guest, or in its text. When nothing has it, the name is looked for as ordinary words and the note says so. | "with Jake", "with Sam Lee and Ada" |
| `"a phrase"` | Those words, in that order. | "annual plan" |
| Anything else | The words to look for. Filler ("what did I talk about") is dropped. | "pricing", "importer" |

A question with only a time or a kind ("meetings last week") is a **listing**:
the items in range, newest first, each with its summary. When the range holds
more than the page, the longest recordings are listed instead, with a count for
each day (`by_day`) and a note saying so.

A question with words is a **search**: best match first, each item with the
passage that matched and, for a recording, its summary.

The answer always says how the question was read (`understood`), so a caller
can tell "nothing matched" from "the time was read differently than meant".
Filters a caller sets (`kinds`, `since`, `until`, `project`, `recording_type`)
win over what the question says.

Times are read in UTC unless the caller passes an IANA zone: `timezone` on the
MCP tool and REST, `tz` on `/api/search` (the web app and the phone send the
device's zone).

### Meeting or voice note

Most recordings in a library are short voice notes, so "meetings" has to mean
something narrower than "any recording". A recording is a **meeting** when the
device recorded it as one (`kind = 'meeting'`), it is tied to a calendar event,
it has two sides (`transcript_kind = 'conversation'`), or it came from the
meeting bot. Anything else is a **voice note**. Length says nothing: a long
voice note stays a voice note, as in the apps' own Meetings filter. The rule
lives in `recordingTypeIs` / `recordingTypeOf` in `library.ts`.

When a range has no meeting in it, or "meetings about X" matches nothing among
meetings, every recording is used instead and the note says so. A listing
widened this way puts the longest recordings first.

## The index

Words are matched with SQLite FTS5 in D1 (`web/drizzle/0066_search_index.sql`).

- `search_docs` holds one row for each recording, dictation and capture: its
  title, the people on it, its summary, the user's notes and its text.
- `search_fts` is the FTS5 index over those rows (external content, Porter
  stemming, so "pricing" finds "priced" and "prices").
- The owner's id is indexed as a column. Every query names its owner, so one
  account's rows are never ranked for another. The join back to the source
  table still decides what can be read.

Matches are ranked with BM25, with a match in the title counting most, then
people, then the summary and notes, then the text.

### How it stays current

Triggers on `meetings`, `summaries`, `user_notes`, `transcript_segments`,
`calendar_events` (its guests), `dictations` and `captures` insert a row into
`search_refresh`. A trigger on
`search_refresh` rebuilds that item's row in `search_docs` and removes the
request. No application code writes the index.

Transcript lines are the one exception to "every write refreshes": while a
recording is being transcribed its lines arrive in bulk and the index is left
alone; the move to status `complete` builds the row once. After that, a line
that is edited, added or removed rebuilds the row. Code that rewrites many
lines of a finished recording should take it out of `complete` first, or the
row is rebuilt once per line.

### Rebuilding

Safe to run at any time, for one item or all of them:

```sql
-- one recording
INSERT INTO search_refresh (source, item_id) VALUES ('meeting', '<id>');

-- everything
INSERT INTO search_refresh (source, item_id) SELECT 'meeting', id FROM meetings WHERE deleted_at IS NULL;
INSERT INTO search_refresh (source, item_id) SELECT 'dictation', id FROM dictations WHERE deleted_at IS NULL;
INSERT INTO search_refresh (source, item_id) SELECT 'capture', id FROM captures WHERE deleted_at IS NULL;
```

The migration ends with the second form, and every statement in it can be run
again.

### Changing what is indexed

The row is built in SQL inside the `search_refresh_*` triggers. To index a new
field, write a migration that drops and recreates the trigger, adds a trigger
on the table the field lives in if it has none, and ends with the rebuild
above.

### D1 export

`wrangler d1 export` does not export a database that has a virtual table. D1's
Time Travel backups are not affected, and are the way to restore.

If a SQL export is needed, the index has to come out for the length of it.
Dropping `search_fts` alone is not enough: the three `search_docs_*` triggers
write to it, so every write to a recording, dictation or capture would fail.
Drop them with it:

```sql
DROP TRIGGER search_docs_ai;
DROP TRIGGER search_docs_ad;
DROP TRIGGER search_docs_au;
DROP TABLE search_fts;
```

Writes carry on and `search_docs` keeps following them. Searches fail until
the index is back, so pick a quiet moment. After the export, run the `CREATE
VIRTUAL TABLE` and the three `search_docs_*` `CREATE TRIGGER` statements from
`0066_search_index.sql` again, then fill the index from the rows:

```sql
INSERT INTO search_fts (search_fts) VALUES ('rebuild');
```

## Meaning

Recordings and dictations are also embedded (Workers AI, Vectorize). A search
asks by meaning when:

- the question has three or more words to look for, or
- it has one or two and the word matches do not fill the page.

So "pricing" with a page of word matches costs no model call, and "what did we
decide about how much to charge" is asked both ways at once. A listing never
calls the model.

The lists are merged by reciprocal rank: items with every word count most, then
items close in meaning, then items with only some of the words. When the model
or the index is down, or the day's limit is spent, the word matches come back
with a note.

## Passages

`search_transcripts` and `ask_library` (`web/src/server/library-memory.ts`)
read transcript lines. They use the index to pick the 40 recordings a question
is most likely about, plus the ones close in meaning, and read lines from those
only. A time in the question limits the range. A question that only names a time
gets the opening lines of that range's longest recordings, with no model call.

When the index names no recording for the words (a part of a word, or a script
the tokenizer splits differently), lines are read from the 300 newest
recordings in range instead, so the cost does not grow with the library. When
older ones were left out, the result is marked as truncated and says so, also
when nothing was found: `search_transcripts` adds a note and `ask_library` a
warning, so "no passages" is not read as "not in the library".

## The iPhone app

The phone keeps its own FTS5 index of the library for offline search
(`mobile/EavesyKit/Sources/EavesyKit/Library.swift`). See `mobile/README.md`.
