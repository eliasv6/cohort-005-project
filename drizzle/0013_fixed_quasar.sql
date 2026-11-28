CREATE TABLE `announcement_lessons` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`announcement_id` integer NOT NULL,
	`lesson_id` integer NOT NULL,
	`lesson_title` text NOT NULL,
	`position` integer NOT NULL,
	FOREIGN KEY (`announcement_id`) REFERENCES `announcements`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `announcement_lessons_announcement_idx` ON `announcement_lessons` (`announcement_id`);--> statement-breakpoint
CREATE INDEX `announcement_lessons_lesson_idx` ON `announcement_lessons` (`lesson_id`);--> statement-breakpoint
CREATE TABLE `announcements` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`course_id` integer NOT NULL,
	`sender_id` integer NOT NULL,
	`note` text,
	`sent_at` text NOT NULL,
	`recipient_count` integer NOT NULL,
	FOREIGN KEY (`course_id`) REFERENCES `courses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `announcements_course_idx` ON `announcements` (`course_id`);