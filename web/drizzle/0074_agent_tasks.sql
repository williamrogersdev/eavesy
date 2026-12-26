CREATE TABLE `agent_task_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`user_id` text NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`agent` text NOT NULL,
	`connection` text,
	`connection_id` text,
	`text` text NOT NULL,
	`refs_json` text DEFAULT '[]' NOT NULL,
	`facts_json` text,
	`request_id` text,
	`args_hash` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `agent_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_entries_seq_uq` ON `agent_task_entries` (`task_id`,`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_entries_request_uq` ON `agent_task_entries` (`user_id`,`connection_id`,`request_id`);--> statement-breakpoint
CREATE TABLE `agent_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`folder_id` text,
	`parent_id` text,
	`title` text NOT NULL,
	`brief` text NOT NULL,
	`workspace` text,
	`status` text NOT NULL,
	`for_agent` text,
	`created_by` text NOT NULL,
	`holder` text,
	`holder_connection_id` text,
	`claim_id` text,
	`lease_until` integer,
	`seq` integer NOT NULL,
	`last_entry_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_tasks_user_status_idx` ON `agent_tasks` (`user_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `agent_tasks_parent_idx` ON `agent_tasks` (`parent_id`);--> statement-breakpoint
CREATE INDEX `agent_tasks_folder_idx` ON `agent_tasks` (`folder_id`);