import { and, eq, inArray, or } from "drizzle-orm";
import {
  comments,
  courses,
  enrollments,
  lessons,
  modules,
  UserRole,
  users,
} from "~/db/schema";
import type { Queryable } from "~/db/types";
import { enqueueBulkArchive, enqueueTrigger } from "./outbox.server";

// ─── Discussion events ───
// One function per Cadence action, each called by the server function that
// performs it, inside its transaction.

const INSTRUCTOR_QUESTIONS_URL = "/instructor/questions";

/** That Question on the lesson page (the anchor is in comment-thread.tsx). */
function questionUrl(question: {
  courseSlug: string;
  lessonId: number;
  questionId: number;
}) {
  return `/courses/${question.courseSlug}/lessons/${question.lessonId}#comment-${question.questionId}`;
}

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
      courseSlug: courses.slug,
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

/** Knock's limit on recipients per trigger. */
const MAX_RECIPIENTS = 1000;

type ReplyWorkflow = "question-answered" | "new-reply" | "instructor-new-reply";

/**
 * Reply posted. Everyone who took part in the thread (asked the Question or
 * replied in it, posts from before launch and deleted posts included) hears
 * about it, except the Replier:
 *
 * - the Question's author gets Question answered (type 1) when this Reply is
 *   the Question's only live Answer, otherwise New reply (type 2);
 * - every other Student gets New reply (type 2);
 * - the course's Instructor gets Instructor new reply (type 11).
 *
 * Students, the Question's author included, need an Enrollment on the course.
 * Platform Admins get nothing: their Notifications are out of scope.
 */
export function replyPosted(
  tx: Queryable,
  now: Date,
  input: { replyId: number }
) {
  const posted = tx
    .select({ parentId: comments.parentId })
    .from(comments)
    .where(eq(comments.id, input.replyId))
    .get();
  if (!posted) throw new Error("Reply not found");
  if (posted.parentId === null) {
    throw new Error("replyPosted was given a Question");
  }
  const question = getQuestionContext(tx, posted.parentId);
  if (!question) throw new Error("Question not found");

  // Every post in the thread, deleted ones too: a deleted post still means
  // its author took part, and a deleted Question keeps its readable Replies.
  const posts = tx
    .select({
      id: comments.id,
      parentId: comments.parentId,
      authorId: comments.userId,
      authorRole: users.role,
      deletedAt: comments.deletedAt,
    })
    .from(comments)
    .innerJoin(users, eq(comments.userId, users.id))
    .where(
      or(
        eq(comments.id, question.questionId),
        eq(comments.parentId, question.questionId)
      )
    )
    .all();

  const reply = posts.find(
    (post) => post.id === input.replyId && post.deletedAt === null
  );
  if (!reply) return;

  // An Answer is a live Reply by the course's Instructor or a Platform Admin.
  const isStaff = (post: (typeof posts)[number]) =>
    post.authorId === question.instructorId ||
    post.authorRole === UserRole.Admin;
  const answers = posts.filter(
    (post) => post.parentId !== null && post.deletedAt === null && isStaff(post)
  );
  const answersQuestion = answers.length === 1 && answers[0].id === reply.id;

  const others = posts.filter((post) => post.authorId !== reply.authorId);
  const instructorTookPart = others.some(
    (post) => post.authorId === question.instructorId
  );
  const studentIds = enrolledOnCourse(tx, question.courseId, [
    ...new Set(others.filter((post) => !isStaff(post)).map((p) => p.authorId)),
  ]);
  const authorIsAnswered =
    answersQuestion && studentIds.includes(question.authorId);

  const send = (workflow: ReplyWorkflow, recipientIds: number[]) => {
    for (let i = 0; i < recipientIds.length; i += MAX_RECIPIENTS) {
      enqueueTrigger(tx, now, {
        workflow,
        recipientIds: recipientIds.slice(i, i + MAX_RECIPIENTS),
        actorId: reply.authorId,
        data: {
          url: questionUrl(question),
          course_id: String(question.courseId),
          course_title: question.courseTitle,
          lesson_id: String(question.lessonId),
          lesson_title: question.lessonTitle,
          question_id: String(question.questionId),
          reply_id: String(reply.id),
        },
      });
    }
  };

  if (authorIsAnswered) send("question-answered", [question.authorId]);
  send(
    "new-reply",
    authorIsAnswered
      ? studentIds.filter((userId) => userId !== question.authorId)
      : studentIds
  );
  if (instructorTookPart) send("instructor-new-reply", [question.instructorId]);
}

/**
 * Comment soft-deleted: archives the Unread Notifications that would send
 * someone to it, so nobody follows a link to content that's gone. Read ones
 * stay in Inbox history.
 *
 * - A Reply: every Unread message with its `reply_id`, Question answered
 *   included.
 * - A Question: only its Unread New Question. The Replies stay readable, so
 *   Notifications about them (types 1, 2 and 11) stay too.
 */
export function commentSoftDeleted(
  tx: Queryable,
  now: Date,
  input: { commentId: number }
) {
  const comment = tx
    .select({ id: comments.id, parentId: comments.parentId })
    .from(comments)
    .where(eq(comments.id, input.commentId))
    .get();
  if (!comment) throw new Error("Question or Reply not found");

  if (comment.parentId === null) {
    enqueueBulkArchive(tx, now, {
      workflow: "new-question",
      triggerData: { question_id: String(comment.id) },
    });
  } else {
    enqueueBulkArchive(tx, now, {
      triggerData: { reply_id: String(comment.id) },
    });
  }
}

/** The given users who have an Enrollment on the course, in the given order. */
function enrolledOnCourse(tx: Queryable, courseId: number, userIds: number[]) {
  if (userIds.length === 0) return [];
  const enrolled = new Set(
    tx
      .select({ userId: enrollments.userId })
      .from(enrollments)
      .where(
        and(
          eq(enrollments.courseId, courseId),
          inArray(enrollments.userId, userIds)
        )
      )
      .all()
      .map((row) => row.userId)
  );
  return userIds.filter((userId) => enrolled.has(userId));
}
