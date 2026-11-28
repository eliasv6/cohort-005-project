CREATE TABLE `notification_outbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`operation` text NOT NULL,
	`workflow` text,
	`recipients` text NOT NULL,
	`actor_id` integer,
	`data` text NOT NULL,
	`cancellation_key` text,
	`lane` text,
	`created_at` text NOT NULL,
	`sent_at` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` text,
	`last_error` text,
	`failed_at` text,
	`archived_message_id` text
);
--> statement-breakpoint
CREATE INDEX `notification_outbox_unsent_idx` ON `notification_outbox` (`sent_at`,`failed_at`);