ALTER TABLE `enrollments` ADD `inactive_nudges_used` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `enrollments` ADD `inactive_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `enrollments` ADD `inactive_armed_at` text;