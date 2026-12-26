CREATE TABLE `mac_links` (
	`device_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`seen_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `mac_links_user_idx` ON `mac_links` (`user_id`,`seen_at`);--> statement-breakpoint
CREATE TABLE `mac_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mcp_token_id` text NOT NULL,
	`source` text NOT NULL,
	`operation` text NOT NULL,
	`status` text NOT NULL,
	`device_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `mac_requests_user_status_idx` ON `mac_requests` (`user_id`,`status`,`created_at`);