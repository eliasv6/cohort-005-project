import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { UserRole } from "~/db/schema";
import { MAX_COMMENT_LENGTH } from "~/lib/comments";
import { editComment, postComment, softDeleteComment } from "./comments.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date(2026, 9, 6, 12, 0, 0);
const LATER = new Date(2026, 9, 7, 9, 30, 0);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let lessonId: number;
let otherLessonId: number;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);

  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();

  [lessonId, otherLessonId] = [1, 2].map(
    (position) =>
      db
        .insert(schema.lessons)
        .values({ moduleId: module.id, title: `Lesson ${position}`, position })
        .returning()
        .get().id
  );
});

function askQuestion(body = "How does this work?") {
  return postComment(db, NOW, {
    authorId: base.user.id,
    lessonId,
    parentId: null,
    body,
  });
}

describe("posting a Question or Reply", () => {
  it("posts a Question at the injected time, with its body trimmed", () => {
    const question = askQuestion("  How does this work?  ");

    expect(question).toMatchObject({
      lessonId,
      userId: base.user.id,
      parentId: null,
      body: "How does this work?",
      createdAt: NOW.toISOString(),
    });
  });

  it("posts a Reply under a Question", () => {
    const question = askQuestion();

    const reply = postComment(db, LATER, {
      authorId: base.instructor.id,
      lessonId,
      parentId: question.id,
      body: "Like this.",
    });

    expect(reply).toMatchObject({
      parentId: question.id,
      createdAt: LATER.toISOString(),
    });
  });

  it("refuses an empty body and one over the limit", () => {
    expect(() => askQuestion("   ")).toThrow(
      "A Question or Reply cannot be empty"
    );
    expect(() => askQuestion("x".repeat(MAX_COMMENT_LENGTH + 1))).toThrow(
      `A Question or Reply must be ${MAX_COMMENT_LENGTH} characters or fewer`
    );
  });

  it("refuses a Reply to a Reply", () => {
    const question = askQuestion();
    const reply = postComment(db, NOW, {
      authorId: base.instructor.id,
      lessonId,
      parentId: question.id,
      body: "Like this.",
    });

    expect(() =>
      postComment(db, NOW, {
        authorId: base.user.id,
        lessonId,
        parentId: reply.id,
        body: "Thanks!",
      })
    ).toThrow("Replies can only be one level deep");
  });

  it("refuses a Reply on a different lesson from its Question", () => {
    const question = askQuestion();

    expect(() =>
      postComment(db, NOW, {
        authorId: base.user.id,
        lessonId: otherLessonId,
        parentId: question.id,
        body: "Wrong place.",
      })
    ).toThrow("That Question is on a different lesson");
  });

  it("refuses a lesson that does not exist", () => {
    expect(() =>
      postComment(db, NOW, {
        authorId: base.user.id,
        lessonId: 9999,
        parentId: null,
        body: "Hello?",
      })
    ).toThrow("Lesson not found");
  });
});

describe("editing a comment", () => {
  it("marks the comment edited at the injected time", () => {
    const question = askQuestion();

    const edited = editComment(db, LATER, {
      commentId: question.id,
      authorId: base.user.id,
      body: "How does this really work?",
    });

    expect(edited).toMatchObject({
      body: "How does this really work?",
      editedAt: LATER.toISOString(),
    });
  });

  it("refuses anyone but the author", () => {
    const question = askQuestion();

    expect(() =>
      editComment(db, LATER, {
        commentId: question.id,
        authorId: base.instructor.id,
        body: "Changed.",
      })
    ).toThrow("You can only edit your own Questions and Replies");
  });
});

describe("soft-deleting a Question or Reply", () => {
  it("lets the author delete their own comment, at the injected time", () => {
    const question = askQuestion();

    const deleted = softDeleteComment(db, LATER, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });

    expect(deleted.deletedAt).toBe(LATER.toISOString());
  });

  it("lets staff delete someone else's comment", () => {
    const question = askQuestion();

    const deleted = softDeleteComment(db, LATER, {
      commentId: question.id,
      actorId: base.instructor.id,
      isStaff: true,
    });

    expect(deleted.deletedAt).toBe(LATER.toISOString());
  });

  it("refuses another Student", () => {
    const question = askQuestion();
    const someoneElse = db
      .insert(schema.users)
      .values({ name: "Ben", email: "ben@example.com", role: UserRole.Student })
      .returning()
      .get();

    expect(() =>
      softDeleteComment(db, LATER, {
        commentId: question.id,
        actorId: someoneElse.id,
        isStaff: false,
      })
    ).toThrow("You can only delete your own Questions and Replies");
  });

  it("keeps the first deletion time when deleted twice", () => {
    const question = askQuestion();
    softDeleteComment(db, NOW, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });

    const again = softDeleteComment(db, LATER, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });

    expect(again.deletedAt).toBe(NOW.toISOString());
  });

  it("refuses to edit a deleted comment", () => {
    const question = askQuestion();
    softDeleteComment(db, NOW, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });

    expect(() =>
      editComment(db, LATER, {
        commentId: question.id,
        authorId: base.user.id,
        body: "Back again.",
      })
    ).toThrow("This Question has been deleted");
  });
});

describe("a Question or Reply that doesn't exist", () => {
  it("is refused by name when replying, editing or deleting", () => {
    expect(() =>
      postComment(db, NOW, {
        authorId: base.user.id,
        lessonId,
        parentId: 999,
        body: "Hello?",
      })
    ).toThrow("Question not found");
    expect(() =>
      editComment(db, NOW, {
        commentId: 999,
        authorId: base.user.id,
        body: "x",
      })
    ).toThrow("Question or Reply not found");
    expect(() =>
      softDeleteComment(db, NOW, {
        commentId: 999,
        actorId: base.user.id,
        isStaff: false,
      })
    ).toThrow("Question or Reply not found");
  });
});
