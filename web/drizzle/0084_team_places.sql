ALTER TABLE `project_members` ADD `via_team` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- A project already shared with a team has everyone in it, as one shared from now on does (repo/project-people.ts).
INSERT INTO `project_members` (`folder_id`, `user_id`, `team_id`, `role`, `via_team`, `created_at`)
SELECT f.id, tm.user_id, tm.team_id,
	CASE WHEN f.user_id = tm.user_id OR tm.role IN ('owner', 'admin') THEN 'manage' ELSE 'work' END,
	f.user_id <> tm.user_id, CAST(unixepoch('subsec') * 1000 AS integer)
FROM folders f INNER JOIN team_members tm ON tm.team_id = f.team_id
WHERE true
ON CONFLICT (`folder_id`, `user_id`) DO NOTHING;
