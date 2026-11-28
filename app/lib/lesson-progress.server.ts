import { and, eq } from "drizzle-orm";
import {
  lessonProgress,
  videoWatchEvents,
  LessonProgressStatus,
} from "~/db/schema";
import type { Queryable } from "~/db/types";
import * as notifications from "~/lib/notifications.server";

// ─── Lesson progress and watch events ───
// What a Student does on a lesson: opening it, marking it complete, and how
// far they got in its video. Each function takes the database (or a
// transaction), the current time and its input, and does its writes in one
// transaction.

type LessonProgressRow = typeof lessonProgress.$inferSelect;

export type LessonProgressInput = { userId: number; lessonId: number };

function getLessonProgress(db: Queryable, input: LessonProgressInput) {
  return db
    .select()
    .from(lessonProgress)
    .where(
      and(
        eq(lessonProgress.userId, input.userId),
        eq(lessonProgress.lessonId, input.lessonId)
      )
    )
    .get();
}

/**
 * Marks a lesson the Student has opened as in progress. A lesson they have
 * already completed stays completed.
 */
export function markLessonInProgress(
  db: Queryable,
  now: Date,
  input: LessonProgressInput
): LessonProgressRow {
  return db.transaction((tx) => {
    const existing = getLessonProgress(tx, input);

    if (existing) {
      if (existing.status === LessonProgressStatus.Completed) {
        return existing;
      }
      return tx
        .update(lessonProgress)
        .set({ status: LessonProgressStatus.InProgress })
        .where(eq(lessonProgress.id, existing.id))
        .returning()
        .get();
    }

    return tx
      .insert(lessonProgress)
      .values({
        userId: input.userId,
        lessonId: input.lessonId,
        status: LessonProgressStatus.InProgress,
      })
      .returning()
      .get();
  });
}

/**
 * Marks a lesson complete for the Student, as of `now`, then re-checks their
 * Progress on the course (halfway and Completed).
 */
export function completeLesson(
  db: Queryable,
  now: Date,
  input: LessonProgressInput
): LessonProgressRow {
  const completedAt = now.toISOString();

  return db.transaction((tx) => {
    const existing = getLessonProgress(tx, input);

    const progress = existing
      ? tx
          .update(lessonProgress)
          .set({ status: LessonProgressStatus.Completed, completedAt })
          .where(eq(lessonProgress.id, existing.id))
          .returning()
          .get()
      : tx
          .insert(lessonProgress)
          .values({
            userId: input.userId,
            lessonId: input.lessonId,
            status: LessonProgressStatus.Completed,
            completedAt,
          })
          .returning()
          .get();

    // The Progress re-check goes first: a completion that makes the
    // Enrollment Completed then re-arms nothing, rather than arming an
    // Inactive generation only to cancel it.
    notifications.lessonCompleted(tx, now, input);
    notifications.activityRecorded(tx, now, input);
    return progress;
  });
}

export type WatchEventInput = {
  userId: number;
  lessonId: number;
  eventType: string;
  positionSeconds: number;
};

/**
 * Records one event from a lesson's video player. An event past the start of
 * the video is a Watched second, which counts as activity on the course.
 */
export function recordWatchEvent(
  db: Queryable,
  now: Date,
  input: WatchEventInput
) {
  return db.transaction((tx) => {
    const event = tx
      .insert(videoWatchEvents)
      .values({ ...input, createdAt: now.toISOString() })
      .returning()
      .get();
    if (input.positionSeconds > 0) {
      notifications.activityRecorded(tx, now, {
        userId: input.userId,
        lessonId: input.lessonId,
      });
    }
    return event;
  });
}
