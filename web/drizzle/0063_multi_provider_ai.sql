DROP INDEX IF EXISTS `users_byo_keys_idx`;--> statement-breakpoint
ALTER TABLE `users` ADD `byo_openai_key` text;--> statement-breakpoint
ALTER TABLE `users` ADD `byo_gemini_key` text;--> statement-breakpoint
ALTER TABLE `users` ADD `assistant_effort` text;--> statement-breakpoint
CREATE INDEX `users_byo_keys_idx` ON `users` (`id`) WHERE byo_anthropic_key IS NOT NULL OR byo_openai_key IS NOT NULL OR byo_gemini_key IS NOT NULL OR byo_deepgram_key IS NOT NULL OR byo_openrouter_key IS NOT NULL;
