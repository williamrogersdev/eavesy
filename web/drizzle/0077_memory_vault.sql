CREATE TABLE `memory_cards` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`topic` text NOT NULL,
	`section` text NOT NULL,
	`body` text NOT NULL,
	`state` text NOT NULL,
	`source` text NOT NULL,
	`capture` text,
	`meeting` text,
	`created` integer NOT NULL,
	`updated` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`capture`) REFERENCES `captures`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`meeting`) REFERENCES `meetings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_unique` ON `memory_cards` (`user_id`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `memory_recent` ON `memory_cards` (`user_id`,`state`,`updated`);--> statement-breakpoint
CREATE TABLE `memory_reviews` (
	`user_id` text PRIMARY KEY NOT NULL,
	`enabled` integer NOT NULL,
	`cursor` integer NOT NULL,
	`after_id` text NOT NULL,
	`due` integer NOT NULL,
	`reviewed` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `memory_due` ON `memory_reviews` (`enabled`,`due`);