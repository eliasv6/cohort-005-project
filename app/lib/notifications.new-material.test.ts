import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { sendAnnouncement } from "./announcements.server";
import { deleteLesson, deleteModule } from "./curriculum.server";
import {
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "./notifications.server";

// New material (type 3): an Instructor's Announcement reaches the Students
// with an Enrollment on the course.

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const LATER = new Date("2026-12-01T12:00:05.000Z");
/** 10 s after LATER: an archive waits that long after the triggers it archives. */
const HELD = new Date("2026-12-01T12:00:15.000Z");

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;
let basics: { id: number };
let joins: { id: number };
let outerJoins: { id: number };

function addModule(title: string, position: number) {
  return db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title, position })
    .returning()
    .get();
}

function addLesson(moduleId: number, title: string, position: number) {
  return db
    .insert(schema.lessons)
    .values({ moduleId, title, position })
    .returning()
    .get();
}

function addStudent(name: string) {
  return db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`,
      role: schema.UserRole.Student,
    })
    .returning()
    .get();
}

function enroll(userId: number, extra: { completedAt?: string } = {}) {
  return db
    .insert(schema.enrollments)
    .values({
      userId,
      courseId: base.course.id,
      enrolledAt: NOW.toISOString(),
      ...extra,
    })
    .returning()
    .get();
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();

  const first = addModule("Basics", 1);
  const second = addModule("Joins", 2);
  basics = addLesson(first.id, "Intro", 1);
  joins = addLesson(second.id, "Joins 101", 1);
  outerJoins = addLesson(second.id, "Outer joins", 2);
});

describe("new-material (type 3)", () => {
  it("sends the announced lessons, in course order, to an enrolled Student", async () => {
    enroll(base.user.id);

    const announcement = sendAnnouncement(db, NOW, {
      courseId: base.course.id,
      senderId: base.instructor.id,
      lessonIds: [outerJoins.id, joins.id],
      note: "Two new lessons on joins.",
    });
    await drainOutbox(db, LATER, knock);

    expect(knock.rejected).toEqual([]);
    expect(knock.triggers).toEqual([
      {
        workflow: "new-material",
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
          url: `/courses/test-course/lessons/${joins.id}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          announcement_id: String(announcement.id),
          lessons: [
            { id: String(joins.id), title: "Joins 101" },
            { id: String(outerJoins.id), title: "Outer joins" },
          ],
          note: "Two new lessons on joins.",
        },
        cancellationKey: null,
        idempotencyKey: expect.stringMatching(/^outbox-\d+$/),
      },
    ]);
  });

  it("sends a null note when the Instructor leaves it blank", async () => {
    enroll(base.user.id);

    announce([joins.id], "   ");
    await drainOutbox(db, LATER, knock);

    expect(knock.rejected).toEqual([]);
    expect(knock.triggers.map((trigger) => trigger.data.note)).toEqual([null]);
  });

  it("notifies Completed Enrollments and Students with an Open Refund Request", async () => {
    const completed = addStudent("Cara Completed");
    enroll(completed.id, { completedAt: NOW.toISOString() });
    const refunding = addStudent("Rafa Refunding");
    enroll(refunding.id);
    const purchase = db
      .insert(schema.purchases)
      .values({
        userId: refunding.id,
        courseId: base.course.id,
        amountPaid: 4900,
        createdAt: NOW.toISOString(),
      })
      .returning()
      .get();
    db.insert(schema.refunds)
      .values({
        purchaseId: purchase.id,
        reason: "Not for me",
        requestedAt: NOW.toISOString(),
      })
      .run();

    const announcement = announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    expect(recipientIds()).toEqual([
      String(completed.id),
      String(refunding.id),
    ]);
    expect(announcement.recipientCount).toBe(2);
  });

  it("notifies only Students with an Enrollment on this course, and never the sender", async () => {
    enroll(base.user.id);
    addStudent("Nora Notenrolled");
    // An Admin with an Enrollment who sends the Announcement themselves.
    const admin = db
      .insert(schema.users)
      .values({
        name: "Ada Admin",
        email: "ada@example.com",
        role: schema.UserRole.Admin,
      })
      .returning()
      .get();
    enroll(admin.id);

    sendAnnouncement(db, NOW, {
      courseId: base.course.id,
      senderId: admin.id,
      lessonIds: [joins.id],
      note: null,
    });
    await drainOutbox(db, LATER, knock);

    expect(recipientIds()).toEqual([String(base.user.id)]);
    expect(knock.triggers[0]?.actor).toEqual({
      id: String(admin.id),
      name: "Ada Admin",
    });
  });

  it("notifies a Student with two Enrollments on the course once", async () => {
    enroll(base.user.id);
    enroll(base.user.id);

    announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    expect(recipientIds()).toEqual([String(base.user.id)]);
  });

  it("doesn't send an earlier Announcement to a Student who enrols after it", async () => {
    enroll(base.user.id);
    announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    const late = addStudent("Lou Late");
    enroll(late.id);
    await drainOutbox(db, LATER, knock);

    expect(recipientIds()).toEqual([String(base.user.id)]);
  });

  it("sends nothing to Knock when nobody is enrolled", async () => {
    const announcement = announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([]);
    expect(announcement.recipientCount).toBe(0);
  });

  it("splits the recipients into triggers of at most 1,000", async () => {
    const students = db
      .insert(schema.users)
      .values(
        Array.from({ length: 2001 }, (_, i) => ({
          name: `Student ${i + 1}`,
          email: `student${i + 1}@example.com`,
          role: schema.UserRole.Student,
        }))
      )
      .returning()
      .all();
    db.insert(schema.enrollments)
      .values(
        students.map((student) => ({
          userId: student.id,
          courseId: base.course.id,
          enrolledAt: NOW.toISOString(),
        }))
      )
      .run();

    const announcement = announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    expect(knock.rejected).toEqual([]);
    expect(knock.triggers.map((trigger) => trigger.recipients.length)).toEqual(
      [1000, 1000, 1]
    );
    expect(new Set(recipientIds()).size).toBe(2001);
    expect(announcement.recipientCount).toBe(2001);
    const announcementIds = new Set(
      knock.triggers.map((trigger) => trigger.data.announcement_id)
    );
    expect(announcementIds).toEqual(new Set([String(announcement.id)]));
  });

  it("refuses an Announcement with no lessons", () => {
    expect(() => announce([])).toThrow("Pick at least one lesson");
  });

  it("refuses a lesson from another course", () => {
    const other = db
      .insert(schema.courses)
      .values({
        title: "Other Course",
        slug: "other-course",
        description: "Another course",
        salesCopy: "## Other",
        instructorId: base.instructor.id,
        categoryId: base.category.id,
        status: schema.CourseStatus.Published,
      })
      .returning()
      .get();
    const otherModule = db
      .insert(schema.modules)
      .values({ courseId: other.id, title: "Elsewhere", position: 1 })
      .returning()
      .get();
    const stray = addLesson(otherModule.id, "Stray", 1);

    expect(() => announce([joins.id, stray.id])).toThrow(
      "Every announced lesson must be on this course"
    );
  });
});

describe("new-material when announced lessons are deleted", () => {
  beforeEach(() => {
    enroll(base.user.id);
  });

  it("archives the Unread Notifications once every announced lesson is gone", async () => {
    const announcement = announce([joins.id, outerJoins.id]);
    await drainOutbox(db, LATER, knock);

    deleteLesson(db, LATER, { lessonId: joins.id });
    await drainOutbox(db, HELD, knock);
    expect(knock.bulkArchives).toEqual([]);

    deleteLesson(db, LATER, { lessonId: outerJoins.id });
    await drainOutbox(db, HELD, knock);
    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-material",
        triggerData: { announcement_id: String(announcement.id) },
      },
    ]);
  });

  it("holds the archive until 10 s after the Announcement's Notifications were sent", async () => {
    announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    deleteLesson(db, LATER, { lessonId: joins.id });
    await drainOutbox(db, new Date(HELD.getTime() - 1), knock);
    expect(knock.bulkArchives).toEqual([]);
    expect(knock.feed(String(base.user.id))).toHaveLength(1);

    await drainOutbox(db, HELD, knock);
    expect(knock.feed(String(base.user.id))).toEqual([]);
  });

  it("archives once when a module delete takes every announced lesson", async () => {
    const announcement = announce([joins.id, outerJoins.id]);
    await drainOutbox(db, LATER, knock);

    const joinsModule = db
      .select()
      .from(schema.lessons)
      .all()
      .find((lesson) => lesson.id === joins.id);
    if (!joinsModule) throw new Error("lesson missing");
    deleteModule(db, LATER, { moduleId: joinsModule.moduleId });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-material",
        triggerData: { announcement_id: String(announcement.id) },
      },
    ]);
  });

  it("archives only the Announcements whose lessons are all gone", async () => {
    const onlyJoins = announce([joins.id]);
    announce([basics.id, joins.id]);
    await drainOutbox(db, LATER, knock);

    deleteLesson(db, LATER, { lessonId: joins.id });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-material",
        triggerData: { announcement_id: String(onlyJoins.id) },
      },
    ]);
  });

  it("archives nothing when a lesson no Announcement listed is deleted", async () => {
    announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    deleteLesson(db, LATER, { lessonId: outerJoins.id });
    await drainOutbox(db, HELD, knock);

    expect(knock.bulkArchives).toEqual([]);
  });

  it("retries a bulk archive that failed", async () => {
    const announcement = announce([joins.id]);
    await drainOutbox(db, LATER, knock);

    knock.failNext("bulkArchive");
    deleteLesson(db, LATER, { lessonId: joins.id });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await drainOutbox(db, HELD, knock);
    expect(first.failedAttempts).toBe(1);
    expect(knock.bulkArchives).toEqual([]);

    await drainOutbox(db, new Date(HELD.getTime() + 60_000), knock);
    expect(knock.bulkArchives).toEqual([
      {
        workflow: "new-material",
        triggerData: { announcement_id: String(announcement.id) },
      },
    ]);
  });
});

function announce(lessonIds: number[], note: string | null = null) {
  return sendAnnouncement(db, NOW, {
    courseId: base.course.id,
    senderId: base.instructor.id,
    lessonIds,
    note,
  });
}

function recipientIds() {
  return knock.triggers.flatMap((trigger) =>
    trigger.recipients.map((recipient) => recipient.id)
  );
}
