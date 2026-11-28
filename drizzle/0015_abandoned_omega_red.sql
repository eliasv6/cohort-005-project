ALTER TABLE `notification_outbox` ADD `retried_at` text;--> statement-breakpoint
ALTER TABLE `notification_outbox` ADD `discarded_at` text;