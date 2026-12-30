ALTER TABLE `captures` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `note_files` ADD `author_id` text;--> statement-breakpoint
ALTER TABLE `vault_log` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `vault_log` ADD `author_id` text;