import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { UserRole } from "~/db/schema";
import { editComment, postComment, softDeleteComment } from "./comments.server";
import { deleteLesson, deleteModule } from "./curriculum.server";
import {
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "./notifications.server";

// Reply posted (types 1, 2, 11), through the Cadence server functions and the
// strict Knock fake.

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const LATER = new Date("2026-12-01T12:00:05.000Z");

function after(date: Date, ms: number) {
  return new Date(date.getTime() + ms);
}

/** 10 s after LATER: an archive waits that long after the triggers it archives. */
const HELD = after(LATER, 10_000);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let lessonId: number;
let knock: FakeKnock;

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();

  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();
  lessonId = db
    .insert(schema.lessons)
    .values({ moduleId: module.id, title: "Joins 101", position: 1 })
    .returning()
    .get().id;
});

function addUser(name: string, role: UserRole = UserRole.Student) {
  return db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/\W+/g, ".")}@example.com`,
      role,
    })
    .returning()
    .get();
}

function enroll(userId: number) {
  db.insert(schema.enrollments)
    .values({
      userId,
      courseId: base.course.id,
      enrolledAt: NOW.toISOString(),
    })
    .run();
}

function ask(authorId: number) {
  return postComment(db, NOW, {
    authorId,
    lessonId,
    parentId: null,
    body: "How does this work?",
  });
}

function reply(authorId: number, questionId: number) {
  return postComment(db, NOW, {
    authorId,
    lessonId,
    parentId: questionId,
    body: "Like this.",
  });
}

/** Drains, then forgets what was sent so far, so a test sees only what follows. */
async function settle() {
  await drainOutbox(db, LATER, knock);
  knock.triggers.length = 0;
}

/** Each trigger as `workflow → recipient ids`, in the order Knock got them. */
function sent() {
  return knock.triggers.map(
    (trigger) =>
      `${trigger.workflow} → ${trigger.recipients.map((r) => r.id).join(",")}`
  );
}

/**
 * A user's feed in the fake, oldest first, as `workflow reply_id` (or
 * `question_id` when there is no Reply). Archived messages are gone from it.
 */
function feed(userId: number) {
  return knock
    .feed(String(userId))
    .map(
      (message) =>
        `${message.workflow} ${message.data.reply_id ?? message.data.question_id}`
    );
}

describe("question-answered (type 1)", () => {
  it("sends the Instructor's first Answer to the Question's author, with the Replier as actor", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    await settle();

    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(knock.rejected).toEqual([]);
    expect(knock.triggers).toEqual([
      {
        workflow: "question-answered",
        recipients: [
          {
            id: String(base.user.id),
            name: "Test User",
            email: "test@example.com",
          },
        ],
        actor: { id: String(base.instructor.id), name: "Test Instructor" },
        data: {
          occurred_at: NOW.toISOString(),
          url: `/courses/test-course/lessons/${lessonId}#comment-${question.id}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          lesson_id: String(lessonId),
          lesson_title: "Joins 101",
          question_id: String(question.id),
          reply_id: String(answer.id),
        },
        cancellationKey: null,
        idempotencyKey: expect.stringMatching(/^outbox-\d+$/),
      },
    ]);
  });

  it("is sent for a Platform Admin's first Answer too", async () => {
    const admin = addUser("Alex Rivera", UserRole.Admin);
    enroll(base.user.id);
    const question = ask(base.user.id);
    await settle();

    reply(admin.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`question-answered → ${base.user.id}`]);
  });

  it("is not sent for a second Answer, which arrives as a new-reply", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    reply(base.instructor.id, question.id);
    await settle();

    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`new-reply → ${base.user.id}`]);
  });

  it("is not sent for a Student's Reply, so a later Answer still sends it", async () => {
    const ben = addUser("Ben Student");
    enroll(base.user.id);
    enroll(ben.id);
    const question = ask(base.user.id);
    await settle();

    reply(ben.id, question.id);
    await drainOutbox(db, LATER, knock);
    expect(sent()).toEqual([`new-reply → ${base.user.id}`]);
    await settle();

    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);
    expect(sent()).toEqual([
      `question-answered → ${base.user.id}`,
      `new-reply → ${ben.id}`,
    ]);
  });

  it("is sent again when the only Answer was deleted and the Question is answered anew", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    softDeleteComment(db, NOW, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await settle();

    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`question-answered → ${base.user.id}`]);
  });

  it("is sent for an Answer on a deleted Question, whose Replies stay readable", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    softDeleteComment(db, NOW, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });
    await settle();

    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`question-answered → ${base.user.id}`]);
  });

  it("is not sent when the Question's author has no Enrollment on the course", async () => {
    const question = ask(base.user.id);
    await settle();

    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([]);
  });
});

describe("new-reply (type 2)", () => {
  it("goes to every other enrolled Student who asked or replied, in one Notification each", async () => {
    const [ben, cara, dev] = ["Ben", "Cara", "Dev"].map((name) => {
      const user = addUser(name);
      enroll(user.id);
      return user;
    });
    enroll(base.user.id);
    const question = ask(base.user.id);
    reply(ben.id, question.id);
    reply(cara.id, question.id);
    await settle();

    reply(dev.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([
      expect.objectContaining({
        workflow: "new-reply",
        recipients: [
          expect.objectContaining({ id: String(base.user.id) }),
          expect.objectContaining({ id: String(ben.id) }),
          expect.objectContaining({ id: String(cara.id) }),
        ],
        actor: { id: String(dev.id), name: "Dev" },
      }),
    ]);
  });

  it("skips a Student in the thread who no longer has an Enrollment", async () => {
    const ben = addUser("Ben");
    const cara = addUser("Cara");
    enroll(base.user.id);
    enroll(cara.id);
    const question = ask(base.user.id);
    reply(ben.id, question.id);
    await settle();

    reply(cara.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`new-reply → ${base.user.id}`]);
  });

  it("still goes to a Student whose only Reply in the thread was deleted, since they took part", async () => {
    const ben = addUser("Ben");
    const cara = addUser("Cara");
    for (const user of [base.user, ben, cara]) enroll(user.id);
    const question = ask(base.user.id);
    const benReply = reply(ben.id, question.id);
    softDeleteComment(db, NOW, {
      commentId: benReply.id,
      actorId: ben.id,
      isStaff: false,
    });
    await settle();

    reply(cara.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`new-reply → ${base.user.id},${ben.id}`]);
  });

  it("still goes to the author of a deleted Question", async () => {
    const ben = addUser("Ben");
    for (const user of [base.user, ben]) enroll(user.id);
    const question = ask(base.user.id);
    reply(ben.id, question.id);
    softDeleteComment(db, NOW, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });
    await settle();

    reply(ben.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`new-reply → ${base.user.id}`]);
  });

  it("never goes to a Platform Admin who took part", async () => {
    const admin = addUser("Alex Rivera", UserRole.Admin);
    enroll(admin.id);
    enroll(base.user.id);
    const question = ask(base.user.id);
    reply(admin.id, question.id);
    await settle();

    reply(base.user.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([]);
  });

  it("sends each Reply as its own Notification", async () => {
    const ben = addUser("Ben");
    enroll(base.user.id);
    enroll(ben.id);
    const question = ask(base.user.id);
    await settle();

    const first = reply(ben.id, question.id);
    const second = reply(ben.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(
      knock.triggers.map((trigger) => [trigger.workflow, trigger.data.reply_id])
    ).toEqual([
      ["new-reply", String(first.id)],
      ["new-reply", String(second.id)],
    ]);
  });
});

describe("instructor-new-reply (type 11)", () => {
  it("goes to the course's Instructor once they have replied in the thread", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    reply(base.instructor.id, question.id);
    await settle();

    const studentReply = reply(base.user.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(knock.rejected).toEqual([]);
    expect(knock.triggers).toEqual([
      expect.objectContaining({
        workflow: "instructor-new-reply",
        recipients: [
          {
            id: String(base.instructor.id),
            name: "Test Instructor",
            email: "instructor@example.com",
          },
        ],
        actor: { id: String(base.user.id), name: "Test User" },
        data: expect.objectContaining({
          url: `/courses/test-course/lessons/${lessonId}#comment-${question.id}`,
          question_id: String(question.id),
          reply_id: String(studentReply.id),
        }),
      }),
    ]);
  });

  it("goes to the Instructor who asked the Question", async () => {
    enroll(base.user.id);
    const question = ask(base.instructor.id);
    await settle();

    reply(base.user.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`instructor-new-reply → ${base.instructor.id}`]);
  });

  it("still goes to an Instructor whose only Reply in the thread was deleted", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    softDeleteComment(db, NOW, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await settle();

    reply(base.user.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`instructor-new-reply → ${base.instructor.id}`]);
  });

  it("is not sent to an Instructor who hasn't taken part in the thread", async () => {
    const ben = addUser("Ben");
    enroll(base.user.id);
    enroll(ben.id);
    const question = ask(base.user.id);
    await settle();

    reply(ben.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([`new-reply → ${base.user.id}`]);
  });
});

describe("Reply posted, for everyone", () => {
  it("never notifies the Replier, even on their own Question", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    reply(base.instructor.id, question.id);
    await settle();

    reply(base.user.id, question.id);
    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([
      `instructor-new-reply → ${base.instructor.id}`,
      `new-reply → ${base.user.id}`,
    ]);
  });

  it("counts posts from before launch as taking part", async () => {
    const ben = addUser("Ben");
    enroll(base.user.id);
    enroll(ben.id);
    // Written straight to the table, as posts from before launch were.
    const question = db
      .insert(schema.comments)
      .values({
        userId: base.user.id,
        lessonId,
        parentId: null,
        body: "Asked before launch",
        createdAt: NOW.toISOString(),
      })
      .returning()
      .get();
    db.insert(schema.comments)
      .values({
        userId: base.instructor.id,
        lessonId,
        parentId: question.id,
        body: "Answered before launch",
        createdAt: NOW.toISOString(),
      })
      .run();

    reply(ben.id, question.id);
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([
      `new-reply → ${base.user.id}`,
      `instructor-new-reply → ${base.instructor.id}`,
    ]);
  });

  it("sends nothing when a Reply is edited", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    await settle();

    editComment(db, LATER, {
      commentId: answer.id,
      authorId: base.instructor.id,
      body: "Like this, see the docs.",
    });
    await drainOutbox(db, LATER, knock);

    expect(sent()).toEqual([]);
  });
});

describe("soft-deleting a Reply", () => {
  it("archives the Unread Notifications about it, the Question answered included", async () => {
    const ben = addUser("Ben");
    for (const user of [base.user, ben]) enroll(user.id);
    const question = ask(base.user.id);
    const benReply = reply(ben.id, question.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);
    expect(feed(base.user.id)).toEqual([
      `new-reply ${benReply.id}`,
      `question-answered ${answer.id}`,
    ]);
    expect(feed(ben.id)).toEqual([`new-reply ${answer.id}`]);

    softDeleteComment(db, LATER, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      { workflow: null, triggerData: { reply_id: String(answer.id) } },
    ]);
    expect(feed(base.user.id)).toEqual([`new-reply ${benReply.id}`]);
    expect(feed(ben.id)).toEqual([]);
  });

  it("keeps a Notification that was already read", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);
    knock.readFeed(String(base.user.id));

    softDeleteComment(db, LATER, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await drainOutbox(db, HELD, knock);

    expect(feed(base.user.id)).toEqual([`question-answered ${answer.id}`]);
  });

  it("archives once, even when the Reply is deleted twice", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    for (let i = 0; i < 2; i++) {
      softDeleteComment(db, LATER, {
        commentId: answer.id,
        actorId: base.instructor.id,
        isStaff: true,
      });
    }
    await drainOutbox(db, LATER, knock);
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toHaveLength(1);
  });

  it("goes through the outbox, so a Knock failure is retried", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    knock.failNext("bulkArchive");
    softDeleteComment(db, LATER, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await drainOutbox(db, HELD, knock);
    expect(feed(base.user.id)).toEqual([`question-answered ${answer.id}`]);

    await drainOutbox(db, after(HELD, 30_000), knock);
    expect(feed(base.user.id)).toEqual([]);
  });

  it("is safe to send twice, because it archives Unread messages only", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    const request = {
      workflow: null,
      triggerData: { reply_id: String(answer.id) },
    };
    await knock.bulkArchive(request);
    await knock.bulkArchive(request);

    expect(feed(base.user.id)).toEqual([]);
    expect(knock.bulkArchives).toHaveLength(2);
  });
});

describe("an archive waits for the Notifications it archives", () => {
  it("holds a Reply's archive until 10 s after its Notifications were sent", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    softDeleteComment(db, LATER, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await drainOutbox(db, after(LATER, 9_000), knock);
    expect(knock.bulkArchives).toEqual([]);

    await drainOutbox(db, after(LATER, 10_000), knock);
    expect(knock.bulkArchives).toEqual([
      { workflow: null, triggerData: { reply_id: String(answer.id) } },
    ]);
    expect(feed(base.user.id)).toEqual([]);
  });

  it("never goes before a Notification it archives that is still unsent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enroll(base.user.id);
    const question = ask(base.user.id);
    await settle();

    knock.failNext("trigger");
    const answer = reply(base.instructor.id, question.id);
    softDeleteComment(db, NOW, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await drainOutbox(db, LATER, knock);
    await drainOutbox(db, after(LATER, 20_000), knock);
    expect(knock.bulkArchives).toEqual([]);

    await drainOutbox(db, after(LATER, 30_000), knock);
    expect(feed(base.user.id)).toEqual([`question-answered ${answer.id}`]);
    expect(knock.bulkArchives).toEqual([]);

    await drainOutbox(db, after(LATER, 40_000), knock);
    expect(feed(base.user.id)).toEqual([]);
  });

  it("holds a Question's archive for its new-question only", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    await drainOutbox(db, NOW, knock);
    reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);

    softDeleteComment(db, LATER, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });
    await drainOutbox(db, after(NOW, 10_000), knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-question",
        triggerData: { question_id: String(question.id) },
      },
    ]);
  });
});

describe("soft-deleting a Question", () => {
  it("archives only the Unread new-question about it, keeping its Reply Notifications", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    const followUp = reply(base.user.id, question.id);
    await drainOutbox(db, LATER, knock);
    expect(feed(base.instructor.id)).toEqual([
      `new-question ${question.id}`,
      `instructor-new-reply ${followUp.id}`,
    ]);

    softDeleteComment(db, LATER, {
      commentId: question.id,
      actorId: base.user.id,
      isStaff: false,
    });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-question",
        triggerData: { question_id: String(question.id) },
      },
    ]);
    expect(feed(base.instructor.id)).toEqual([
      `instructor-new-reply ${followUp.id}`,
    ]);
    expect(feed(base.user.id)).toEqual([`question-answered ${answer.id}`]);
  });
});

describe("deleting the lesson a thread is on", () => {
  it("archives the Unread Notifications about each comment it soft-deletes", async () => {
    const ben = addUser("Ben");
    for (const user of [base.user, ben]) enroll(user.id);
    const question = ask(base.user.id);
    const benReply = reply(ben.id, question.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);
    expect(feed(base.instructor.id)).toEqual([`new-question ${question.id}`]);
    expect(feed(base.user.id)).toEqual([
      `new-reply ${benReply.id}`,
      `question-answered ${answer.id}`,
    ]);

    deleteLesson(db, LATER, { lessonId });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-question",
        triggerData: { question_id: String(question.id) },
      },
      { workflow: null, triggerData: { reply_id: String(benReply.id) } },
      { workflow: null, triggerData: { reply_id: String(answer.id) } },
    ]);
    for (const user of [base.user, ben, base.instructor]) {
      expect(feed(user.id)).toEqual([]);
    }
  });

  it("doesn't archive again for a comment that was already deleted", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    softDeleteComment(db, NOW, {
      commentId: answer.id,
      actorId: base.instructor.id,
      isStaff: true,
    });
    await drainOutbox(db, LATER, knock);
    await drainOutbox(db, HELD, knock);
    knock.bulkArchives.length = 0;

    deleteLesson(db, LATER, { lessonId });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-question",
        triggerData: { question_id: String(question.id) },
      },
    ]);
  });

  it("archives them when the lesson goes with its module", async () => {
    enroll(base.user.id);
    const question = ask(base.user.id);
    const answer = reply(base.instructor.id, question.id);
    await drainOutbox(db, LATER, knock);
    const lesson = db
      .select({ moduleId: schema.lessons.moduleId })
      .from(schema.lessons)
      .where(eq(schema.lessons.id, lessonId))
      .get();
    if (!lesson) throw new Error("lesson missing");
    const { moduleId } = lesson;

    deleteModule(db, LATER, { moduleId });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-question",
        triggerData: { question_id: String(question.id) },
      },
      { workflow: null, triggerData: { reply_id: String(answer.id) } },
    ]);
    expect(feed(base.user.id)).toEqual([]);
    expect(feed(base.instructor.id)).toEqual([]);
  });
});

describe("the strict Knock fake's archive", () => {
  it("refuses an archive with no trigger-data filter, which would archive everything", async () => {
    await expect(
      knock.bulkArchive({ workflow: "new-question", triggerData: {} })
    ).rejects.toMatchObject({ status: 422 });
    expect(knock.bulkArchives).toEqual([]);
  });
});
