CREATE TABLE `agent_memories` (
	`capture_id` text PRIMARY KEY NOT NULL,
	`category` text NOT NULL,
	FOREIGN KEY (`capture_id`) REFERENCES `captures`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `mcp_tokens` ADD `agent_mode` text DEFAULT 'recall' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_tokens` ADD `agent_activity` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `oauth_codes` ADD `agent_mode` text DEFAULT 'recall' NOT NULL;