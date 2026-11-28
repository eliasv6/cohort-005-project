import { and, eq, inArray, isNull, or } from "drizzle-orm";
import {
  comments,
  lessonProgress,
  lessons,
  modules,
  quizAnswers,
  quizAttempts,
  quizOptions,
  quizQuestions,
  quizzes,
  videoWatchEvents,
} from "~/db/schema";
import type { Queryable, Tx } from "~/db/types";
import * as notifications from "~/lib/notifications.server";

// ─── Curriculum ───
// Removing lessons from a course. Deleting a module deletes its lessons, and
// both go through removeLesson, so anything that must happen when a lesson
// leaves a course happens either way. Each function takes the database (or a
// transaction), the current time and its input, and does its writes in one
// transaction. Once the lessons are gone, every Enrollment on the course has
// its Progress re-checked, with Notifications.

type Lesson = typeof lessons.$inferSelect;
type Module = typeof modules.$inferSelect;

/** Deletes a lesson's quiz, with its questions, options, attempts and answers. */
function removeQuizzes(tx: Tx, lessonId: number) {
  const quizIds = tx
    .select({ id: quizzes.id })
    .from(quizzes)
    .where(eq(quizzes.lessonId, lessonId))
    .all()
    .map((quiz) => quiz.id);
  if (quizIds.length === 0) return;

  const questionIds = tx
    .select({ id: quizQuestions.id })
    .from(quizQuestions)
    .where(inArray(quizQuestions.quizId, quizIds))
    .all()
    .map((question) => question.id);
  const attemptIds = tx
    .select({ id: quizAttempts.id })
    .from(quizAttempts)
    .where(inArray(quizAttempts.quizId, quizIds))
    .all()
    .map((attempt) => attempt.id);

  tx.delete(quizAnswers)
    .where(
      or(
        inArray(quizAnswers.attemptId, attemptIds),
        inArray(quizAnswers.questionId, questionIds)
      )
    )
    .run();
  tx.delete(quizAttempts).where(inArray(quizAttempts.quizId, quizIds)).run();
  tx.delete(quizOptions)
    .where(inArray(quizOptions.questionId, questionIds))
    .run();
  tx.delete(quizQuestions).where(inArray(quizQuestions.quizId, quizIds)).run();
  tx.delete(quizzes).where(inArray(quizzes.id, quizIds)).run();
}

/**
 * The one place a lesson is deleted. Its Student data goes with it: lesson
 * progress, watch events and quiz data are deleted, and its comments are
 * soft-deleted and detached from it, so read Notifications about them still
 * show the deleted state. Unread ones about a newly soft-deleted comment are
 * archived, as when the comment is deleted on its own.
 */
function removeLesson(tx: Tx, now: Date, lessonId: number): Lesson | undefined {
  tx.delete(lessonProgress).where(eq(lessonProgress.lessonId, lessonId)).run();
  tx.delete(videoWatchEvents)
    .where(eq(videoWatchEvents.lessonId, lessonId))
    .run();
  removeQuizzes(tx, lessonId);
  const softDeleted = tx
    .update(comments)
    .set({ deletedAt: now.toISOString() })
    .where(and(eq(comments.lessonId, lessonId), isNull(comments.deletedAt)))
    .returning({ id: comments.id })
    .all();
  for (const comment of softDeleted) {
    notifications.commentSoftDeleted(tx, now, { commentId: comment.id });
  }
  tx.update(comments)
    .set({ lessonId: null })
    .where(eq(comments.lessonId, lessonId))
    .run();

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

function getModuleCourseId(tx: Tx, moduleId: number): number | undefined {
  return tx
    .select({ courseId: modules.courseId })
    .from(modules)
    .where(eq(modules.id, moduleId))
    .get()?.courseId;
}

export type DeleteLessonInput = { lessonId: number };

export function deleteLesson(
  db: Queryable,
  now: Date,
  input: DeleteLessonInput
): Lesson | undefined {
  return db.transaction((tx) => {
    const lesson = removeLesson(tx, now, input.lessonId);
    if (!lesson) return undefined;

    const courseId = getModuleCourseId(tx, lesson.moduleId);
    if (courseId !== undefined) {
      notifications.lessonsDeleted(tx, now, { courseId });
    }
    return lesson;
  });
}

export type DeleteModuleInput = { moduleId: number };

/** Deletes a module and every lesson in it. */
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

    const deleted = tx
      .delete(modules)
      .where(eq(modules.id, input.moduleId))
      .returning()
      .get();
    if (deleted) {
      notifications.lessonsDeleted(tx, now, { courseId: deleted.courseId });
    }
    return deleted;
  });
}
