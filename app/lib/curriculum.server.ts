import { eq } from "drizzle-orm";
import { lessons, modules } from "~/db/schema";
import type { Queryable, Tx } from "~/db/types";
import * as notifications from "~/lib/notifications.server";

// ─── Curriculum ───
// Removing lessons from a course. Deleting a module deletes its lessons, and
// both go through removeLesson, so anything that must happen when a lesson
// leaves a course happens either way. Each function takes the database (or a
// transaction), the current time and its input, and does its writes in one
// transaction.

type Lesson = typeof lessons.$inferSelect;
type Module = typeof modules.$inferSelect;

/** The one place a lesson is deleted. */
function removeLesson(tx: Tx, now: Date, lessonId: number): Lesson | undefined {
  const removed = tx
    .delete(lessons)
    .where(eq(lessons.id, lessonId))
    .returning()
    .get();
  if (removed) {
    notifications.announcedLessonDeleted(tx, now, { lessonId });
  }
  return removed;
}

export type DeleteLessonInput = { lessonId: number };

export function deleteLesson(
  db: Queryable,
  now: Date,
  input: DeleteLessonInput
): Lesson | undefined {
  return db.transaction((tx) => removeLesson(tx, now, input.lessonId));
}

export type DeleteModuleInput = { moduleId: number };

/** Deletes a module and every lesson in it, or nothing if any can't go. */
export function deleteModule(
  db: Queryable,
  now: Date,
  input: DeleteModuleInput
): Module | undefined {
  return db.transaction((tx) => {
    const moduleLessons = tx
      .select({ id: lessons.id })
      .from(lessons)
      .where(eq(lessons.moduleId, input.moduleId))
      .all();

    for (const lesson of moduleLessons) {
      removeLesson(tx, now, lesson.id);
    }

    return tx
      .delete(modules)
      .where(eq(modules.id, input.moduleId))
      .returning()
      .get();
  });
}
