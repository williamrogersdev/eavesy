CREATE TABLE `note_files` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`capture_id` text NOT NULL,
	`name` text NOT NULL,
	`content_type` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`r2_key` text NOT NULL,
	`secret` text NOT NULL,
	`agent` text,
	`connection` text,
	`uploaded_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`capture_id`) REFERENCES `captures`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `note_files_capture_idx` ON `note_files` (`capture_id`);--> statement-breakpoint
CREATE INDEX `note_files_user_idx` ON `note_files` (`user_id`);--> statement-breakpoint
CREATE INDEX `note_files_pending_idx` ON `note_files` (`created_at`) WHERE uploaded_at IS NULL;--> statement-breakpoint
CREATE TABLE `vault_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`capture_id` text,
	`folder_id` text,
	`action` text NOT NULL,
	`agent` text,
	`connection` text,
	`text` text,
	`r2_key` text,
	`request_key` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`capture_id`) REFERENCES `captures`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `vault_log_user_idx` ON `vault_log` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `vault_log_capture_idx` ON `vault_log` (`capture_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `vault_log_request_uq` ON `vault_log` (`user_id`,`request_key`);