ALTER TABLE `agent_tasks` ADD `kind` text DEFAULT 'work' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `said_json` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `replaces` text;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_tasks_replaces_uq` ON `agent_tasks` (`replaces`);