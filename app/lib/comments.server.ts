import { eq } from "drizzle-orm";
import { comments, courses, lessons, modules } from "~/db/schema";
import type { Queryable } from "~/db/types";
import { MAX_COMMENT_LENGTH, MIN_COMMENT_LENGTH } from "~/lib/comments";
import * as notifications from "~/lib/notifications.server";

// ─── Discussion ───
// Posting, editing and soft-deleting Questions and Replies. Each function
// takes the database (or a transaction), the current time and its input, and
// does its writes in one transaction. A broken rule throws an Error whose
// message is shown to the person as it is.

type Comment = typeof comments.$inferSelect;

function getComment(db: Queryable, commentId: number) {
  return db.select().from(comments).where(eq(comments.id, commentId)).get();
}

function kindOf(comment: Comment) {
  return comment.parentId === null ? "Question" : "Reply";
}

function getCourseForLesson(db: Queryable, lessonId: number) {
  return db
    .select({ courseId: courses.id })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .innerJoin(courses, eq(modules.courseId, courses.id))
    .where(eq(lessons.id, lessonId))
    .get();
}

function assertValidBody(body: string) {
  const trimmed = body.trim();
  if (trimmed.length < MIN_COMMENT_LENGTH) {
    throw new Error("A Question or Reply cannot be empty");
  }
  if (trimmed.length > MAX_COMMENT_LENGTH) {
    throw new Error(
      `A Question or Reply must be ${MAX_COMMENT_LENGTH} characters or fewer`
    );
  }
  return trimmed;
}

export type PostCommentInput = {
  authorId: number;
  lessonId: number;
  /** The Question being replied to, or null to post a Question. */
  parentId: number | null;
  body: string;
};

/** Posts a Question on a lesson, or a Reply under one of its Questions. */
export function postComment(
  db: Queryable,
  now: Date,
  input: PostCommentInput
): Comment {
  const { authorId, lessonId, parentId } = input;
  const body = assertValidBody(input.body);

  return db.transaction((tx) => {
    if (!getCourseForLesson(tx, lessonId)) {
      throw new Error("Lesson not found");
    }

    if (parentId !== null) {
      const parent = getComment(tx, parentId);
      if (!parent) {
        throw new Error("Question not found");
      }
      if (parent.lessonId !== lessonId) {
        throw new Error("That Question is on a different lesson");
      }
      if (parent.parentId !== null) {
        throw new Error("Replies can only be one level deep");
      }
    }

    const comment = tx
      .insert(comments)
      .values({
        userId: authorId,
        lessonId,
        parentId,
        body,
        createdAt: now.toISOString(),
      })
      .returning()
      .get();

    if (parentId === null) {
      notifications.questionPosted(tx, now, { questionId: comment.id });
    } else {
      notifications.replyPosted(tx, now, { replyId: comment.id });
    }

    return comment;
  });
}

export type EditCommentInput = {
  commentId: number;
  authorId: number;
  body: string;
};

/** Changes the body of the author's own live comment. */
export function editComment(
  db: Queryable,
  now: Date,
  input: EditCommentInput
): Comment {
  const body = assertValidBody(input.body);

  return db.transaction((tx) => {
    const existing = getComment(tx, input.commentId);
    if (!existing) {
      throw new Error("Question or Reply not found");
    }
    if (existing.deletedAt !== null) {
      throw new Error(`This ${kindOf(existing)} has been deleted`);
    }
    if (existing.userId !== input.authorId) {
      throw new Error("You can only edit your own Questions and Replies");
    }

    return tx
      .update(comments)
      .set({ body, editedAt: now.toISOString() })
      .where(eq(comments.id, existing.id))
      .returning()
      .get();
  });
}

export type SoftDeleteCommentInput = {
  commentId: number;
  actorId: number;
  /** The course's Instructor or a Platform Admin, who may delete anyone's. */
  isStaff: boolean;
};

/**
 * Soft-deletes a Question or Reply. A comment already deleted is returned as
 * it is, keeping its first deletion time.
 */
export function softDeleteComment(
  db: Queryable,
  now: Date,
  input: SoftDeleteCommentInput
): Comment {
  return db.transaction((tx) => {
    const existing = getComment(tx, input.commentId);
    if (!existing) {
      throw new Error("Question or Reply not found");
    }
    if (existing.userId !== input.actorId && !input.isStaff) {
      throw new Error("You can only delete your own Questions and Replies");
    }
    if (existing.deletedAt !== null) {
      return existing;
    }

    const deleted = tx
      .update(comments)
      .set({ deletedAt: now.toISOString() })
      .where(eq(comments.id, existing.id))
      .returning()
      .get();
    notifications.commentSoftDeleted(tx, now, { commentId: deleted.id });
    return deleted;
  });
}
