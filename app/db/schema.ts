import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";

export enum UserRole {
  Student = "student",
  Instructor = "instructor",
  Admin = "admin",
}

export enum CourseStatus {
  Draft = "draft",
  Published = "published",
  Archived = "archived",
}

export enum LessonProgressStatus {
  NotStarted = "not_started",
  InProgress = "in_progress",
  Completed = "completed",
}

export enum QuestionType {
  MultipleChoice = "multiple_choice",
  TrueFalse = "true_false",
}

export enum RefundStatus {
  Open = "open",
  Approved = "approved",
  Declined = "declined",
}

export enum TeamMemberRole {
  Admin = "admin",
  Member = "member",
}

// ─── Tables ───

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  role: text("role").notNull().$type<UserRole>(),
  avatarUrl: text("avatar_url"),
  bio: text("bio"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const categories = sqliteTable("categories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
});

export const courses = sqliteTable("courses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  slug: text("slug").notNull().unique(),
  description: text("description").notNull(),
  notes: text("notes"),
  // Markdown, non-empty. Enforced on write.
  salesCopy: text("sales_copy").notNull(),
  instructorId: integer("instructor_id")
    .notNull()
    .references(() => users.id),
  categoryId: integer("category_id")
    .notNull()
    .references(() => categories.id),
  status: text("status").notNull().$type<CourseStatus>(),
  coverImageUrl: text("cover_image_url"),
  price: integer("price").notNull().default(0),
  pppEnabled: integer("ppp_enabled", { mode: "boolean" })
    .notNull()
    .default(true),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const modules = sqliteTable("modules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  courseId: integer("course_id")
    .notNull()
    .references(() => courses.id),
  title: text("title").notNull(),
  position: integer("position").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const lessons = sqliteTable("lessons", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  moduleId: integer("module_id")
    .notNull()
    .references(() => modules.id),
  title: text("title").notNull(),
  content: text("content"),
  videoUrl: text("video_url"),
  githubRepoUrl: text("github_repo_url"),
  position: integer("position").notNull(),
  durationMinutes: integer("duration_minutes"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const enrollments = sqliteTable(
  "enrollments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    courseId: integer("course_id")
      .notNull()
      .references(() => courses.id),
    enrolledAt: text("enrolled_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    // Stamped the first time Progress reaches 100%. It stays set when lessons
    // are added later.
    completedAt: text("completed_at"),
    // Stamped the first time Progress reaches 50%, so halfway is sent at most
    // once per Enrollment.
    halfwayAt: text("halfway_at"),
    // The Student's latest activity on the course: a Watched second or a
    // lesson completion. Opening a lesson page doesn't count. Null until the
    // first activity, which cancels Not started.
    lastActiveAt: text("last_active_at"),
    // Inactive nudges (type 6). Cadence holds the "at most twice" budget.
    // `inactiveArmedAt` is the `lastActiveAt` the live generation was armed
    // from (re-arming is debounced to once an hour, so it can trail
    // `lastActiveAt`). `inactiveNudgesUsed` (0–2) counts the nudges used up
    // before that activity. `inactiveGeneration` is in the cancellation key
    // `inactive:<id>:<generation>`, and goes up by one on every re-arm.
    inactiveNudgesUsed: integer("inactive_nudges_used").notNull().default(0),
    inactiveGeneration: integer("inactive_generation").notNull().default(0),
    inactiveArmedAt: text("inactive_armed_at"),
    // The Student muted progress Notifications (Your progress) for this
    // course. While set, nothing time-based is armed and halfway and Completed
    // aren't sent. An approved refund deletes the row, so buying again starts
    // unmuted.
    motivationMuted: integer("motivation_muted", { mode: "boolean" })
      .notNull()
      .default(false),
  },
  (table) => [index("enrollments_course_idx").on(table.courseId)]
);

export const lessonProgress = sqliteTable(
  "lesson_progress",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    lessonId: integer("lesson_id")
      .notNull()
      .references(() => lessons.id),
    status: text("status").notNull().$type<LessonProgressStatus>(),
    completedAt: text("completed_at"),
  },
  (table) => [
    index("lesson_progress_user_lesson_idx").on(table.userId, table.lessonId),
  ]
);

export const quizzes = sqliteTable("quizzes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  lessonId: integer("lesson_id")
    .notNull()
    .references(() => lessons.id),
  title: text("title").notNull(),
  passingScore: real("passing_score").notNull(),
});

export const quizQuestions = sqliteTable("quiz_questions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  quizId: integer("quiz_id")
    .notNull()
    .references(() => quizzes.id),
  questionText: text("question_text").notNull(),
  questionType: text("question_type").notNull().$type<QuestionType>(),
  position: integer("position").notNull(),
});

export const quizOptions = sqliteTable("quiz_options", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  questionId: integer("question_id")
    .notNull()
    .references(() => quizQuestions.id),
  optionText: text("option_text").notNull(),
  isCorrect: integer("is_correct", { mode: "boolean" }).notNull(),
});

export const quizAttempts = sqliteTable("quiz_attempts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  quizId: integer("quiz_id")
    .notNull()
    .references(() => quizzes.id),
  score: real("score").notNull(),
  passed: integer("passed", { mode: "boolean" }).notNull(),
  attemptedAt: text("attempted_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const quizAnswers = sqliteTable("quiz_answers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  attemptId: integer("attempt_id")
    .notNull()
    .references(() => quizAttempts.id),
  questionId: integer("question_id")
    .notNull()
    .references(() => quizQuestions.id),
  selectedOptionId: integer("selected_option_id")
    .notNull()
    .references(() => quizOptions.id),
});

export const purchases = sqliteTable(
  "purchases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    courseId: integer("course_id")
      .notNull()
      .references(() => courses.id),
    amountPaid: integer("amount_paid").notNull(),
    country: text("country"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (table) => [index("purchases_course_idx").on(table.courseId)]
);

export const refunds = sqliteTable(
  "refunds",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    purchaseId: integer("purchase_id")
      .notNull()
      .references(() => purchases.id),
    status: text("status")
      .notNull()
      .$type<RefundStatus>()
      .default(RefundStatus.Open),
    // The student's own words, in the box on the course page.
    reason: text("reason").notNull(),
    // Null until someone approves — a declined request refunds nothing.
    amountRefunded: integer("amount_refunded"),
    requestedAt: text("requested_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    resolvedAt: text("resolved_at"),
    resolvedByUserId: integer("resolved_by_user_id").references(() => users.id),
    // The Platform Admin's note to the buyer. Required on a decline, optional
    // on an approval. Enforced on write.
    decisionNote: text("decision_note"),
  },
  (table) => [index("refunds_purchase_idx").on(table.purchaseId)]
);

export const teams = sqliteTable("teams", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const teamMembers = sqliteTable("team_members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: integer("team_id")
    .notNull()
    .references(() => teams.id),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  role: text("role").notNull().$type<TeamMemberRole>(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const coupons = sqliteTable("coupons", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: integer("team_id")
    .notNull()
    .references(() => teams.id),
  courseId: integer("course_id")
    .notNull()
    .references(() => courses.id),
  code: text("code").notNull().unique(),
  purchaseId: integer("purchase_id")
    .notNull()
    .references(() => purchases.id),
  redeemedByUserId: integer("redeemed_by_user_id").references(() => users.id),
  redeemedAt: text("redeemed_at"),
  // Set on every Unclaimed Seat when its Team Licence's Refund Request is
  // approved. The Seat can never be claimed after that.
  refundedAt: text("refunded_at"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const courseRatings = sqliteTable(
  "course_ratings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    courseId: integer("course_id")
      .notNull()
      .references(() => courses.id),
    // Whole stars, 1–5. Enforced on write.
    rating: integer("rating").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (table) => [
    uniqueIndex("course_ratings_user_course_unique").on(
      table.userId,
      table.courseId
    ),
  ]
);

export const comments = sqliteTable(
  "comments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    // Null once the lesson is deleted. Its comments are soft-deleted and
    // detached rather than removed, so read Notifications about them still
    // resolve to a deleted comment.
    lessonId: integer("lesson_id").references(() => lessons.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    // Null for a top-level comment. Replies are one level deep only — a parent
    // must itself be top-level. Enforced on write.
    parentId: integer("parent_id").references(
      (): AnySQLiteColumn => comments.id
    ),
    // Markdown, 1–5000 chars. Enforced on write, rendered by
    // renderComment (untrusted input — never renderMarkdown).
    body: text("body").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    // Null until the author edits. An explicit column rather than comparing
    // updatedAt to createdAt, which collide when both writes land in the same
    // millisecond.
    editedAt: text("edited_at"),
    // Soft delete. Deleted top-level comments keep their replies readable.
    deletedAt: text("deleted_at"),
  },
  (table) => [
    index("comments_lesson_idx").on(table.lessonId),
    index("comments_parent_idx").on(table.parentId),
  ]
);

export const videoWatchEvents = sqliteTable("video_watch_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  lessonId: integer("lesson_id")
    .notNull()
    .references(() => lessons.id),
  eventType: text("event_type").notNull(),
  positionSeconds: real("position_seconds").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export enum OutboxOperation {
  Trigger = "trigger",
  Cancel = "cancel",
  Archive = "archive",
  CourseActivity = "course-activity",
}

// One row per Knock call, written in the same transaction as the event that
// causes it and sent after commit by the notifications drainer. Only the
// notifications module reads or writes it.
export const notificationOutbox = sqliteTable(
  "notification_outbox",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    operation: text("operation").notNull().$type<OutboxOperation>(),
    // The Knock workflow key, for a trigger or a cancel. On an archive, the one
    // workflow it is limited to, or null for every workflow.
    workflow: text("workflow"),
    // User ids, at most 1,000. Identified inline (name, email) at send time.
    recipients: text("recipients", { mode: "json" })
      .notNull()
      .$type<number[]>(),
    // The acting person, sent as Knock's inline `actor`. Null when none.
    actorId: integer("actor_id"),
    // The trigger's `data` as snapshotted when the row is written, without
    // `occurred_at`, which is this row's `createdAt`. On an archive, its
    // trigger-data filter (and `recipients` is empty).
    data: text("data", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>(),
    cancellationKey: text("cancellation_key"),
    // `enrollment:<id>` or `course-activity:<course>`. Rows without a lane are
    // independent.
    lane: text("lane"),
    createdAt: text("created_at").notNull(),
    sentAt: text("sent_at"),
    attempts: integer("attempts").notNull().default(0),
    // Null means due now.
    nextAttemptAt: text("next_attempt_at"),
    lastError: text("last_error"),
    failedAt: text("failed_at"),
    archivedMessageId: text("archived_message_id"),
    // When a Platform Admin last pressed Retry. The row's 7-day retry budget
    // and its 15-minute "stuck" clock run from here, else from `createdAt`.
    retriedAt: text("retried_at"),
    // When a Platform Admin discarded the row. A discarded row is also failed
    // (`failedAt`), so its lane carries on, and it leaves the admin page.
    discardedAt: text("discarded_at"),
  },
  (table) => [
    index("notification_outbox_unsent_idx").on(table.sentAt, table.failedAt),
  ]
);

// An Instructor's Announcement of new or changed lessons to the Students
// enrolled on their course. Sending one is the only way New material reaches
// Students. `recipientCount` is the number of Students it notified.
export const announcements = sqliteTable(
  "announcements",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    courseId: integer("course_id")
      .notNull()
      .references(() => courses.id),
    senderId: integer("sender_id")
      .notNull()
      .references(() => users.id),
    note: text("note"),
    sentAt: text("sent_at").notNull(),
    recipientCount: integer("recipient_count").notNull(),
  },
  (table) => [index("announcements_course_idx").on(table.courseId)]
);

// The lessons an Announcement announced, snapshotted in course order.
// `lessonId` has no foreign key on purpose: deleting a lesson keeps the row,
// so a partly deleted Announcement still lists what it announced, and the
// notifications module can tell when every announced lesson is gone.
export const announcementLessons = sqliteTable(
  "announcement_lessons",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    announcementId: integer("announcement_id")
      .notNull()
      .references(() => announcements.id),
    lessonId: integer("lesson_id").notNull(),
    lessonTitle: text("lesson_title").notNull(),
    // 1-based position in course order at send time.
    position: integer("position").notNull(),
  },
  (table) => [
    index("announcement_lessons_announcement_idx").on(table.announcementId),
    index("announcement_lessons_lesson_idx").on(table.lessonId),
  ]
);

// The open Course Activity summary (type 12) of one Instructor's course: what
// it has collected since `since`. Only the notifications module reads or
// writes it. A row is created at the first bump after launch, so the first
// summary starts at zero. Counts only go up: losing an Enrollment never
// lowers them. Ratings aren't counted here: the drainer derives them at send
// time from the ratings updated since `since`.
export const courseActivity = sqliteTable(
  "course_activity",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    instructorId: integer("instructor_id")
      .notNull()
      .references(() => users.id),
    courseId: integer("course_id")
      .notNull()
      .references(() => courses.id),
    // When the open summary started collecting.
    since: text("since").notNull(),
    // Running totals of the open summary, including bumps not sent yet.
    newEnrollments: integer("new_enrollments").notNull().default(0),
    completions: integer("completions").notNull().default(0),
    // What the last summary Knock accepted showed. Once the Instructor has
    // read it, the drainer subtracts these, so the fresh summary keeps only
    // the bumps that came after it.
    sentNewEnrollments: integer("sent_new_enrollments").notNull().default(0),
    sentCompletions: integer("sent_completions").notNull().default(0),
    // When the first bump not yet in a sent summary happened, or null if
    // there is none. A fresh summary's `since` starts here.
    pendingSince: text("pending_since"),
  },
  (table) => [
    uniqueIndex("course_activity_instructor_course_unique").on(
      table.instructorId,
      table.courseId
    ),
  ]
);
