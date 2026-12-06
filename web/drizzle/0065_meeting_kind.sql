ALTER TABLE `meetings` ADD `kind` text;--> statement-breakpoint
-- Recordings a device started as meetings before the column existed: the
-- start was logged with its kind. Bumping updated_at sends them through the
-- device change feed again, so phones relabel them.
UPDATE `meetings` SET `kind` = 'meeting', `updated_at` = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE `kind` IS NULL AND `id` IN (
  SELECT `meeting_id` FROM `activity_log`
  WHERE `event_type` = 'meeting.start' AND `meeting_id` IS NOT NULL
    AND json_extract(`metadata_json`, '$.kind') = 'meeting'
);
