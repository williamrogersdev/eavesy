CREATE TABLE `computer_links` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`secret_hash` text NOT NULL,
	`computer_id` text NOT NULL,
	`name` text NOT NULL,
	`given_name` text,
	`platform` text NOT NULL,
	`apps_json` text NOT NULL,
	`status` text DEFAULT 'waiting' NOT NULL,
	`user_id` text,
	`scopes_json` text,
	`agent_mode` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `computer_links_secret_uq` ON `computer_links` (`secret_hash`);--> statement-breakpoint
CREATE INDEX `computer_links_expires_idx` ON `computer_links` (`expires_at`);--> statement-breakpoint
ALTER TABLE `mcp_tokens` ADD `computer_id` text;--> statement-breakpoint
ALTER TABLE `mcp_tokens` ADD `computer` text;--> statement-breakpoint
ALTER TABLE `mcp_tokens` ADD `computer_host` text;--> statement-breakpoint
ALTER TABLE `mcp_tokens` ADD `app` text;