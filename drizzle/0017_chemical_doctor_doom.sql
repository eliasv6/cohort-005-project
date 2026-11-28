CREATE TABLE `course_activity` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`instructor_id` integer NOT NULL,
	`course_id` integer NOT NULL,
	`since` text NOT NULL,
	`new_enrollments` integer DEFAULT 0 NOT NULL,
	`completions` integer DEFAULT 0 NOT NULL,
	`sent_new_enrollments` integer DEFAULT 0 NOT NULL,
	`sent_completions` integer DEFAULT 0 NOT NULL,
	`pending_since` text,
	FOREIGN KEY (`instructor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`course_id`) REFERENCES `courses`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `course_activity_instructor_course_unique` ON `course_activity` (`instructor_id`,`course_id`);