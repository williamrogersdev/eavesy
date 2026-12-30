CREATE TABLE `project_members` (
	`folder_id` text NOT NULL,
	`user_id` text NOT NULL,
	`team_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`folder_id`, `user_id`),
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_members_user_idx` ON `project_members` (`user_id`);--> statement-breakpoint
ALTER TABLE `agent_mail` ADD `recipient_user_id` text;--> statement-breakpoint
ALTER TABLE `agent_mail` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_mail_folder_idx` ON `agent_mail` (`folder_id`,`id`) WHERE folder_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_presence` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_presence_folder_idx` ON `agent_presence` (`folder_id`) WHERE folder_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_task_entries` ADD `author_id` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `team_members` ADD `shares_recordings` integer DEFAULT false NOT NULL;