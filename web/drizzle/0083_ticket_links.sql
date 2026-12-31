ALTER TABLE `agent_tasks` ADD `link_system` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `link_key` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `link_url` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `link_connection_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_tasks_link_uq` ON `agent_tasks` (`user_id`,`link_system`,`link_key`);