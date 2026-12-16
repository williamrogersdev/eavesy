CREATE TABLE `browser_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`connection_id` text,
	`urls` text NOT NULL,
	`state` text NOT NULL,
	`results` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `mcp_tokens`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_jobs_user_idx` ON `browser_jobs` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `browser_jobs_expiry_idx` ON `browser_jobs` (`expires_at`);