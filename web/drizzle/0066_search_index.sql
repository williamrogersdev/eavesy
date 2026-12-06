-- The search index: one row per recording, dictation and capture in `search_docs`, mirrored into the
-- FTS5 table `search_fts`. Triggers keep it current whatever code writes the source tables.
-- Additive and safe to run again: every statement is IF NOT EXISTS, and the backfill at the end
-- rebuilds rows in place. See docs/SEARCH.md.
CREATE TABLE IF NOT EXISTS `search_docs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source` text NOT NULL,
	`item_id` text NOT NULL,
	`user_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`people` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`body` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `search_docs_item_uq` ON `search_docs` (`source`,`item_id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `search_refresh` (
	`source` text NOT NULL,
	`item_id` text NOT NULL
);
--> statement-breakpoint
-- `user_id` is indexed too, so a query names its owner and never ranks another account's rows.
CREATE VIRTUAL TABLE IF NOT EXISTS `search_fts` USING fts5(
	title, people, summary, notes, body, user_id,
	content='search_docs', content_rowid='id',
	tokenize='porter unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_docs_ai` AFTER INSERT ON `search_docs` BEGIN
	INSERT INTO search_fts(rowid, title, people, summary, notes, body, user_id)
	VALUES (new.id, new.title, new.people, new.summary, new.notes, new.body, new.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_docs_ad` AFTER DELETE ON `search_docs` BEGIN
	INSERT INTO search_fts(search_fts, rowid, title, people, summary, notes, body, user_id)
	VALUES ('delete', old.id, old.title, old.people, old.summary, old.notes, old.body, old.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_docs_au` AFTER UPDATE ON `search_docs` BEGIN
	INSERT INTO search_fts(search_fts, rowid, title, people, summary, notes, body, user_id)
	VALUES ('delete', old.id, old.title, old.people, old.summary, old.notes, old.body, old.user_id);
	INSERT INTO search_fts(rowid, title, people, summary, notes, body, user_id)
	VALUES (new.id, new.title, new.people, new.summary, new.notes, new.body, new.user_id);
END;
--> statement-breakpoint
-- A recording's row. Every JSON column is checked with json_valid first: a row that cannot be
-- indexed must never fail the write that touched it.
CREATE TRIGGER IF NOT EXISTS `search_refresh_meeting` AFTER INSERT ON `search_refresh` WHEN new.source = 'meeting' BEGIN
	DELETE FROM search_docs WHERE source = 'meeting' AND item_id = new.item_id;
	INSERT INTO search_docs (source, item_id, user_id, title, people, summary, notes, body)
	SELECT
		'meeting',
		m.id,
		m.user_id,
		m.title,
		trim(
			coalesce((SELECT group_concat(j.value, ', ') FROM json_each(CASE WHEN json_valid(m.speaker_names_json) THEN m.speaker_names_json ELSE '{}' END) j WHERE j.type = 'text'), '')
			|| ' ' ||
			coalesce((SELECT group_concat(json_extract(j.value, '$.entity'), ', ') FROM json_each(CASE WHEN json_valid(s.mentions_json) THEN s.mentions_json ELSE '[]' END) j WHERE j.type = 'object' AND json_extract(j.value, '$.type') = 'person'), '')
			|| ' ' ||
			coalesce((SELECT group_concat(json_extract(j.value, '$.owner'), ', ') FROM json_each(CASE WHEN json_valid(s.action_items_json) THEN s.action_items_json ELSE '[]' END) j WHERE j.type = 'object'), '')
			|| ' ' ||
			coalesce((SELECT group_concat(coalesce(json_extract(j.value, '$.name'), '') || ' ' || coalesce(json_extract(j.value, '$.email'), ''), ', ') FROM calendar_events e, json_each(CASE WHEN json_valid(e.participants_json) THEN e.participants_json ELSE '[]' END) j WHERE e.id = m.calendar_event_id AND j.type = 'object'), '')
		),
		trim(
			coalesce(m.description, '')
			|| char(10) || coalesce(m.summary_override_md, s.tldr, '')
			|| char(10) || coalesce((SELECT group_concat(CASE j.type WHEN 'object' THEN coalesce(json_extract(j.value, '$.text'), '') WHEN 'text' THEN j.value ELSE '' END, '. ') FROM json_each(CASE WHEN json_valid(s.decisions_json) THEN s.decisions_json ELSE '[]' END) j), '')
			|| char(10) || coalesce((SELECT group_concat(CASE j.type WHEN 'object' THEN coalesce(json_extract(j.value, '$.text'), '') WHEN 'text' THEN j.value ELSE '' END, '. ') FROM json_each(CASE WHEN json_valid(s.action_items_json) THEN s.action_items_json ELSE '[]' END) j), '')
			|| char(10) || coalesce((SELECT group_concat(CASE j.type WHEN 'object' THEN coalesce(json_extract(j.value, '$.text'), '') WHEN 'text' THEN j.value ELSE '' END, '. ') FROM json_each(CASE WHEN json_valid(s.follow_ups_json) THEN s.follow_ups_json ELSE '[]' END) j), '')
			|| char(10) || coalesce((SELECT group_concat(CASE j.type WHEN 'object' THEN coalesce(json_extract(j.value, '$.text'), '') WHEN 'text' THEN j.value ELSE '' END, '. ') FROM json_each(CASE WHEN json_valid(s.open_questions_json) THEN s.open_questions_json ELSE '[]' END) j), '')
			|| char(10) || coalesce((SELECT group_concat(CASE j.type WHEN 'text' THEN j.value WHEN 'object' THEN coalesce(json_extract(j.value, '$.entity'), json_extract(j.value, '$.text'), '') ELSE '' END, ', ') FROM json_each(CASE WHEN json_valid(s.topics_json) THEN s.topics_json ELSE '[]' END) j), '')
			|| char(10) || coalesce((SELECT group_concat(json_extract(j.value, '$.entity'), ', ') FROM json_each(CASE WHEN json_valid(s.mentions_json) THEN s.mentions_json ELSE '[]' END) j WHERE j.type = 'object'), '')
		),
		coalesce(n.content_md, ''),
		coalesce(
			m.transcript_override_md,
			m.agent_transcript_md,
			(SELECT group_concat(t.text, char(10)) FROM (SELECT text FROM transcript_segments WHERE meeting_id = m.id ORDER BY start_ms) t),
			''
		)
	FROM meetings m
	LEFT JOIN summaries s ON s.meeting_id = m.id
	LEFT JOIN user_notes n ON n.meeting_id = m.id
	WHERE m.id = new.item_id AND m.deleted_at IS NULL;
	DELETE FROM search_refresh WHERE rowid = new.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_refresh_dictation` AFTER INSERT ON `search_refresh` WHEN new.source = 'dictation' BEGIN
	DELETE FROM search_docs WHERE source = 'dictation' AND item_id = new.item_id;
	INSERT INTO search_docs (source, item_id, user_id, title, body)
	SELECT 'dictation', d.id, d.user_id, d.title,
		CASE WHEN d.cleaned_text IS NULL OR d.cleaned_text = d.transcript THEN d.transcript ELSE d.cleaned_text || char(10) || d.transcript END
	FROM dictations d
	WHERE d.id = new.item_id AND d.deleted_at IS NULL;
	DELETE FROM search_refresh WHERE rowid = new.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_refresh_capture` AFTER INSERT ON `search_refresh` WHEN new.source = 'capture' BEGIN
	DELETE FROM search_docs WHERE source = 'capture' AND item_id = new.item_id;
	INSERT INTO search_docs (source, item_id, user_id, title, summary, notes, body)
	SELECT 'capture', c.id, c.user_id, c.title,
		trim(coalesce(c.app_name, '') || ' ' || coalesce(c.window_title, '') || ' ' || coalesce(c.page_url, '')),
		trim(coalesce(c.user_note, '') || char(10) || coalesce(c.selected_text, '')),
		coalesce(c.transcript, '')
	FROM captures c
	WHERE c.id = new.item_id AND c.deleted_at IS NULL;
	DELETE FROM search_refresh WHERE rowid = new.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_meetings_ai` AFTER INSERT ON `meetings` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.id);
END;
--> statement-breakpoint
-- `status` is here because a recording with no cleaned transcript is indexed from its lines, which
-- are all there once it is complete.
CREATE TRIGGER IF NOT EXISTS `search_meetings_au` AFTER UPDATE OF `title`, `description`, `status`, `deleted_at`, `user_id`, `calendar_event_id`, `speaker_names_json`, `summary_override_md`, `transcript_override_md`, `agent_transcript_md` ON `meetings`
WHEN old.title IS NOT new.title OR old.description IS NOT new.description OR old.status IS NOT new.status
	OR old.deleted_at IS NOT new.deleted_at OR old.user_id IS NOT new.user_id OR old.calendar_event_id IS NOT new.calendar_event_id
	OR old.speaker_names_json IS NOT new.speaker_names_json OR old.summary_override_md IS NOT new.summary_override_md
	OR old.transcript_override_md IS NOT new.transcript_override_md OR old.agent_transcript_md IS NOT new.agent_transcript_md
BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_meetings_ad` AFTER DELETE ON `meetings` BEGIN
	DELETE FROM search_docs WHERE source = 'meeting' AND item_id = old.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_summaries_ai` AFTER INSERT ON `summaries` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_summaries_au` AFTER UPDATE ON `summaries` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_summaries_ad` AFTER DELETE ON `summaries` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', old.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_user_notes_ai` AFTER INSERT ON `user_notes` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_user_notes_au` AFTER UPDATE OF `content_md` ON `user_notes` WHEN old.content_md IS NOT new.content_md BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_user_notes_ad` AFTER DELETE ON `user_notes` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', old.meeting_id);
END;
--> statement-breakpoint
-- Transcript lines. While a recording is being transcribed its lines arrive in bulk and the index
-- is not touched: the move to status 'complete' (search_meetings_au) builds it once. After that a
-- changed, added or removed line is one edit, and rebuilds the recording's row.
CREATE TRIGGER IF NOT EXISTS `search_segments_ai` AFTER INSERT ON `transcript_segments`
WHEN (SELECT status FROM meetings WHERE id = new.meeting_id) = 'complete' BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_segments_au` AFTER UPDATE OF `text`, `meeting_id` ON `transcript_segments`
WHEN (old.text IS NOT new.text OR old.meeting_id IS NOT new.meeting_id) AND (SELECT status FROM meetings WHERE id = new.meeting_id) = 'complete' BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', new.meeting_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_segments_ad` AFTER DELETE ON `transcript_segments`
WHEN (SELECT status FROM meetings WHERE id = old.meeting_id) = 'complete' BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('meeting', old.meeting_id);
END;
--> statement-breakpoint
-- The guests of a calendar event are the people on its recordings.
CREATE TRIGGER IF NOT EXISTS `search_calendar_events_au` AFTER UPDATE OF `participants_json` ON `calendar_events`
WHEN old.participants_json IS NOT new.participants_json BEGIN
	INSERT INTO search_refresh (source, item_id) SELECT 'meeting', id FROM meetings WHERE calendar_event_id = new.id AND deleted_at IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_dictations_ai` AFTER INSERT ON `dictations` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('dictation', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_dictations_au` AFTER UPDATE OF `title`, `transcript`, `cleaned_text`, `deleted_at`, `user_id` ON `dictations`
WHEN old.title IS NOT new.title OR old.transcript IS NOT new.transcript OR old.cleaned_text IS NOT new.cleaned_text
	OR old.deleted_at IS NOT new.deleted_at OR old.user_id IS NOT new.user_id
BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('dictation', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_dictations_ad` AFTER DELETE ON `dictations` BEGIN
	DELETE FROM search_docs WHERE source = 'dictation' AND item_id = old.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_captures_ai` AFTER INSERT ON `captures` BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('capture', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_captures_au` AFTER UPDATE OF `title`, `transcript`, `app_name`, `window_title`, `page_url`, `user_note`, `selected_text`, `deleted_at`, `user_id` ON `captures`
WHEN old.title IS NOT new.title OR old.transcript IS NOT new.transcript OR old.app_name IS NOT new.app_name
	OR old.window_title IS NOT new.window_title OR old.page_url IS NOT new.page_url OR old.user_note IS NOT new.user_note
	OR old.selected_text IS NOT new.selected_text OR old.deleted_at IS NOT new.deleted_at OR old.user_id IS NOT new.user_id
BEGIN
	INSERT INTO search_refresh (source, item_id) VALUES ('capture', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `search_captures_ad` AFTER DELETE ON `captures` BEGIN
	DELETE FROM search_docs WHERE source = 'capture' AND item_id = old.id;
END;
--> statement-breakpoint
-- Index what is already there. Each insert rebuilds one row, so running this again changes nothing.
INSERT INTO search_refresh (source, item_id) SELECT 'meeting', id FROM meetings WHERE deleted_at IS NULL;
--> statement-breakpoint
INSERT INTO search_refresh (source, item_id) SELECT 'dictation', id FROM dictations WHERE deleted_at IS NULL;
--> statement-breakpoint
INSERT INTO search_refresh (source, item_id) SELECT 'capture', id FROM captures WHERE deleted_at IS NULL;
