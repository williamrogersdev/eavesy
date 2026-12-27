ALTER TABLE `mac_links` ADD `apps` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mac_requests` ADD `args_json` text;--> statement-breakpoint
ALTER TABLE `mac_requests` ADD `result_json` text;