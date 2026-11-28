import { eq } from "drizzle-orm";
import { comments, courses, lessons, modules } from "~/db/schema";
import type { Queryable } from "~/db/types";
import { enqueueTrigger } from "./outbox.server";

// ─── Discussion events ───
// One function per Cadence action, each called by the server function that
// performs it, inside its transaction.

const INSTRUCTOR_QUESTIONS_URL = "/instructor/questions";

function getQuestionContext(tx: Queryable, questionId: number) {
  return tx
    .select({
      questionId: comments.id,
      parentId: comments.parentId,
      authorId: comments.userId,
      lessonId: lessons.id,
      lessonTitle: lessons.title,
      courseId: courses.id,
      courseTitle: courses.title,
      instructorId: courses.instructorId,
    })
    .from(comments)
    .innerJoin(lessons, eq(comments.lessonId, lessons.id))
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .innerJoin(courses, eq(modules.courseId, courses.id))
    .where(eq(comments.id, questionId))
    .get();
}

/**
 * Question posted: sends New Question (type 10) to the course's Instructor,
 * unless the Instructor asked it.
 */
export function questionPosted(
  tx: Queryable,
  now: Date,
  input: { questionId: number }
) {
  const question = getQuestionContext(tx, input.questionId);
  if (!question) throw new Error("Question not found");
  if (question.parentId !== null) {
    throw new Error("questionPosted was given a Reply");
  }
  if (question.authorId === question.instructorId) return;

  enqueueTrigger(tx, now, {
    workflow: "new-question",
    recipientIds: [question.instructorId],
    actorId: question.authorId,
    data: {
      url: INSTRUCTOR_QUESTIONS_URL,
      course_id: String(question.courseId),
      course_title: question.courseTitle,
      lesson_id: String(question.lessonId),
      lesson_title: question.lessonTitle,
      question_id: String(question.questionId),
    },
  });
}
