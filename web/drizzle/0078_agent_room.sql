CREATE TABLE `agent_mail` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`sender` text NOT NULL,
	`connection` text,
	`connection_id` text,
	`recipient` text,
	`recipient_key` text,
	`workspace` text,
	`folder_id` text,
	`text` text NOT NULL,
	`refs_json` text DEFAULT '[]' NOT NULL,
	`task_id` text,
	`reply_to` integer,
	`request_key` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_mail_user_idx` ON `agent_mail` (`user_id`,`id`);--> statement-breakpoint
CREATE INDEX `agent_mail_created_idx` ON `agent_mail` (`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_mail_request_uq` ON `agent_mail` (`user_id`,`request_key`);--> statement-breakpoint
CREATE TABLE `agent_presence` (
	`user_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`agent_key` text NOT NULL,
	`agent` text NOT NULL,
	`connection` text NOT NULL,
	`computer` text,
	`doing` text,
	`workspace` text,
	`folder_id` text,
	`read_id` integer DEFAULT 0 NOT NULL,
	`seen_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `connection_id`, `agent_key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_presence_seen_idx` ON `agent_presence` (`seen_at`);