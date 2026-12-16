CREATE TABLE `note_requests` (
	`user_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`request_id` text NOT NULL,
	`tool` text NOT NULL,
	`args_hash` text NOT NULL,
	`capture_id` text,
	`result` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `connection_id`, `request_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `note_requests_user_created_idx` ON `note_requests` (`user_id`,`created_at`);