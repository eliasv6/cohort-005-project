import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { makeIndividualPurchase } from "./enrollments.server";
import { completeLesson } from "./lesson-progress.server";
import { rateCourse } from "./ratings.server";
import { approveRefundRequest, raiseRefundRequest } from "./refunds.server";
import {
  createFakeKnock,
  drainOutbox,
  KnockApiError,
  type FakeKnock,
} from "./notifications.server";

// Course Activity (type 12): one summary per Instructor and course of new
// Enrollments, ratings and Completions, archived and replaced on each bump
// until the Instructor reads it.

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-11-20T09:00:00.000Z");
const minutesLater = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60 * 1000);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
});

let studentCount = 0;

function addStudent() {
  studentCount++;
  return db
    .insert(schema.users)
    .values({
      name: `Student ${studentCount}`,
      email: `student${studentCount}@example.com`,
      role: schema.UserRole.Student,
    })
    .returning()
    .get();
}

function buy(userId: number, at: Date) {
  return makeIndividualPurchase(db, at, {
    buyerId: userId,
    courseId: base.course.id,
    amountPaid: 4900,
    country: null,
  });
}

function refund(userId: number, purchaseId: number, at: Date) {
  const admin = db
    .insert(schema.users)
    .values({
      name: "Platform Admin",
      email: "admin@example.com",
      role: schema.UserRole.Admin,
    })
    .returning()
    .get();
  const raised = raiseRefundRequest(db, purchaseId, userId, "Not for me.", at);
  if (!raised.ok) throw new Error(raised.error);
  const approved = approveRefundRequest(
    db,
    raised.refundRequestId,
    admin.id,
    null,
    at
  );
  if (!approved.ok) throw new Error(approved.error);
}

function addLessons(titles: string[]) {
  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();
  return titles.map(
    (title, i) =>
      db
        .insert(schema.lessons)
        .values({ moduleId: module.id, title, position: i + 1 })
        .returning()
        .get().id
  );
}

function completeAll(userId: number, lessonIds: number[], at: Date) {
  for (const lessonId of lessonIds)
    completeLesson(db, at, { userId, lessonId });
}

function rate(userId: number, rating: number, at: Date) {
  rateCourse(db, at, { userId, courseId: base.course.id, rating });
}

async function drain(at: Date) {
  await drainOutbox(db, at, knock);
  expect(knock.rejected).toEqual([]);
}

const instructorId = () => String(base.instructor.id);

function activityTriggers() {
  return knock.triggers.filter(
    ({ workflow }) => workflow === "course-activity"
  );
}

/** The counts of each summary Knock received, in order. */
function summaries() {
  return activityTriggers().map(({ data }) => ({
    since: data.since,
    new_enrollments: data.new_enrollments,
    completions: data.completions,
    ratings_count: data.ratings_count,
    ratings_average: data.ratings_average,
  }));
}

/** The Instructor's summaries that are still in their Inbox. */
function inbox() {
  return knock
    .feed(instructorId())
    .filter(({ workflow }) => workflow === "course-activity")
    .map(({ data, read }) => ({
      new_enrollments: data.new_enrollments,
      read,
    }));
}

describe("Course Activity (type 12)", () => {
  it("tells the Instructor about a new Enrollment, linking to the course's Students page", async () => {
    buy(addStudent().id, NOW);
    await drain(minutesLater(1));

    expect(knock.triggers).toEqual([
      {
        workflow: "course-activity",
        recipients: [
          {
            id: instructorId(),
            name: "Test Instructor",
            email: "instructor@example.com",
          },
        ],
        actor: null,
        data: {
          occurred_at: NOW.toISOString(),
          url: `/instructor/${base.course.id}/students`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          since: NOW.toISOString(),
          new_enrollments: 1,
          completions: 0,
          ratings_count: 0,
          ratings_average: null,
        },
        cancellationKey: null,
        idempotencyKey: expect.any(String),
      },
    ]);
  });

  it("merges bumps that are still waiting into one send", async () => {
    buy(addStudent().id, NOW);
    buy(addStudent().id, minutesLater(1));
    buy(addStudent().id, minutesLater(2));
    await drain(minutesLater(3));

    expect(summaries()).toEqual([
      {
        since: NOW.toISOString(),
        new_enrollments: 3,
        completions: 0,
        ratings_count: 0,
        ratings_average: null,
      },
    ]);
  });

  it("archives the Unread summary and replaces it with the running totals", async () => {
    buy(addStudent().id, NOW);
    await drain(minutesLater(1));
    buy(addStudent().id, minutesLater(2));
    await drain(minutesLater(3));

    expect(summaries().map((s) => [s.since, s.new_enrollments])).toEqual([
      [NOW.toISOString(), 1],
      [NOW.toISOString(), 2],
    ]);
    expect(knock.messageArchives).toHaveLength(1);
    expect(inbox()).toEqual([{ new_enrollments: 2, read: false }]);
  });

  it("starts a fresh summary after the Instructor reads one, keeping the read one in history", async () => {
    buy(addStudent().id, NOW);
    buy(addStudent().id, minutesLater(1));
    await drain(minutesLater(2));
    knock.readFeed(instructorId());

    buy(addStudent().id, minutesLater(10));
    await drain(minutesLater(11));

    expect(summaries().map((s) => [s.since, s.new_enrollments])).toEqual([
      [NOW.toISOString(), 2],
      [minutesLater(10).toISOString(), 1],
    ]);
    expect(knock.messageArchives).toEqual([]);
    expect(inbox()).toEqual([
      { new_enrollments: 2, read: true },
      { new_enrollments: 1, read: false },
    ]);
  });

  it("counts ratings once per Student at their current value, with the average", async () => {
    const ana = addStudent();
    const ben = addStudent();
    rate(ana.id, 5, NOW);
    rate(ben.id, 2, minutesLater(1));
    rate(ben.id, 4, minutesLater(2));
    await drain(minutesLater(3));

    expect(summaries()).toEqual([
      {
        since: NOW.toISOString(),
        new_enrollments: 0,
        completions: 0,
        ratings_count: 2,
        ratings_average: 4.5,
      },
    ]);
  });

  it("leaves out ratings shown in a summary the Instructor has read", async () => {
    const ana = addStudent();
    const ben = addStudent();
    rate(ana.id, 5, NOW);
    await drain(minutesLater(1));
    knock.readFeed(instructorId());

    rate(ben.id, 3, minutesLater(10));
    await drain(minutesLater(11));

    expect(
      summaries().map((s) => [s.ratings_count, s.ratings_average])
    ).toEqual([
      [1, 5],
      [1, 3],
    ]);
  });

  it("counts a Completion", async () => {
    const lessonIds = addLessons(["Intro", "Joins 101"]);
    const ana = addStudent();
    buy(ana.id, NOW);
    completeAll(ana.id, lessonIds, minutesLater(30));
    await drain(minutesLater(31));

    expect(summaries()).toEqual([
      {
        since: NOW.toISOString(),
        new_enrollments: 1,
        completions: 1,
        ratings_count: 0,
        ratings_average: null,
      },
    ]);
  });

  it("retries only the trigger after the archive succeeded, keeping the running totals", async () => {
    buy(addStudent().id, NOW);
    await drain(minutesLater(1));

    buy(addStudent().id, minutesLater(2));
    knock.failNext("trigger");
    await drain(minutesLater(3));
    expect(knock.messageArchives).toHaveLength(1);
    expect(inbox()).toEqual([]);

    await drain(minutesLater(4));

    expect(summaries().map((s) => [s.since, s.new_enrollments])).toEqual([
      [NOW.toISOString(), 1],
      [NOW.toISOString(), 2],
    ]);
    expect(knock.unreadListings).toHaveLength(2);
    expect(inbox()).toEqual([{ new_enrollments: 2, read: false }]);
  });

  it("never lowers a count when an Enrollment is lost, and losing one sends nothing", async () => {
    const ana = addStudent();
    const { purchase } = buy(ana.id, NOW);
    await drain(minutesLater(1));

    refund(ana.id, purchase.id, minutesLater(5));
    await drain(minutesLater(6));
    expect(activityTriggers()).toHaveLength(1);

    buy(addStudent().id, minutesLater(10));
    await drain(minutesLater(11));
    expect(summaries().map((s) => s.new_enrollments)).toEqual([1, 2]);
  });

  it("tells the Instructor nothing about their own Enrollment or rating", async () => {
    buy(base.instructor.id, NOW);
    rate(base.instructor.id, 5, minutesLater(1));
    rate(addStudent().id, 4, minutesLater(2));
    await drain(minutesLater(3));

    expect(summaries()).toEqual([
      {
        since: minutesLater(2).toISOString(),
        new_enrollments: 0,
        completions: 0,
        ratings_count: 1,
        ratings_average: 4,
      },
    ]);
  });

  it("waits 10 s after the previous summary was sent before replacing it", async () => {
    const sentAt = minutesLater(1);
    const after = (seconds: number) =>
      new Date(sentAt.getTime() + seconds * 1000);
    buy(addStudent().id, NOW);
    await drain(sentAt);

    buy(addStudent().id, after(1));
    await drain(after(2));
    expect(activityTriggers()).toHaveLength(1);

    await drain(after(10));
    expect(summaries().map((s) => s.new_enrollments)).toEqual([1, 2]);
    expect(inbox()).toEqual([{ new_enrollments: 2, read: false }]);
  });

  it("keeps one summary per course, each with its own counts", async () => {
    const other = db
      .insert(schema.courses)
      .values({
        title: "Other Course",
        slug: "other-course",
        description: "Another course",
        salesCopy: "## Other Course",
        instructorId: base.instructor.id,
        categoryId: base.category.id,
        status: schema.CourseStatus.Published,
      })
      .returning()
      .get();
    buy(addStudent().id, NOW);
    makeIndividualPurchase(db, NOW, {
      buyerId: addStudent().id,
      courseId: other.id,
      amountPaid: 4900,
      country: null,
    });
    await drain(minutesLater(1));
    buy(addStudent().id, minutesLater(2));
    await drain(minutesLater(3));

    expect(
      knock
        .feed(instructorId())
        .map(({ data }) => [data.course_title, data.new_enrollments])
    ).toEqual([
      ["Other Course", 1],
      ["Test Course", 2],
    ]);
  });

  it("goes on with a fresh summary when the previous send failed for good", async () => {
    buy(addStudent().id, NOW);
    knock.failNext(
      "listUnreadMessages",
      new KnockApiError("Bad request", { status: 400 })
    );
    await drain(minutesLater(1));
    expect(activityTriggers()).toEqual([]);

    buy(addStudent().id, minutesLater(2));
    await drain(minutesLater(3));
    expect(summaries().map((s) => [s.since, s.new_enrollments])).toEqual([
      [NOW.toISOString(), 2],
    ]);
  });
});
