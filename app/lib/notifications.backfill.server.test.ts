import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { LessonProgressStatus, RefundStatus } from "~/db/schema";
import { makeIndividualPurchase } from "./enrollments.server";
import { completeLesson, recordWatchEvent } from "./lesson-progress.server";
import {
  backfillMotivation,
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "./notifications.server";
import { declineRefundRequest } from "./refunds.server";

// The Motivation backfill: a one-off run at the Motivation phase's launch, so
// Enrollments that predate it are treated as if Motivation had always been
// running. Nothing is caught up and nobody is flooded: Completed and halfway
// are stamped silently, and only the nudges still to come are armed, through
// the same arming function as everything else. The drainer sends them.

type TestDb = ReturnType<typeof createTestDb>;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const LAUNCH = new Date("2026-12-20T12:00:00.000Z");
const before = (ms: number) => new Date(LAUNCH.getTime() - ms);
const after = (ms: number) => new Date(LAUNCH.getTime() + ms);
const iso = (date: Date) => date.toISOString();

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;
let lessonIds: number[];

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();
  lessonIds = ["Intro", "Select", "Joins 101", "Group by"].map(
    (title, i) =>
      db
        .insert(schema.lessons)
        .values({ moduleId: module.id, title, position: i + 1 })
        .returning()
        .get().id
  );
});

// ─── Pre-launch history, written the way Cadence wrote it before launch ───

function addStudent(name: string) {
  return db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/ /g, ".")}@example.com`,
      role: schema.UserRole.Student,
    })
    .returning()
    .get();
}

function enrolBeforeLaunch(
  enrolledAt: Date,
  userId = base.user.id,
  courseId = base.course.id
) {
  return db
    .insert(schema.enrollments)
    .values({ userId, courseId, enrolledAt: iso(enrolledAt) })
    .returning()
    .get();
}

function completedBeforeLaunch(
  lessonId: number,
  at: Date,
  userId = base.user.id
) {
  db.insert(schema.lessonProgress)
    .values({
      userId,
      lessonId,
      status: LessonProgressStatus.Completed,
      completedAt: iso(at),
    })
    .run();
}

function watchedBeforeLaunch(
  lessonId: number,
  at: Date,
  positionSeconds = 30,
  userId = base.user.id
) {
  db.insert(schema.videoWatchEvents)
    .values({
      userId,
      lessonId,
      eventType: "progress",
      positionSeconds,
      createdAt: iso(at),
    })
    .run();
}

async function drain(at = after(HOUR)) {
  await drainOutbox(db, at, knock);
  expect(knock.rejected).toEqual([]);
}

/** A lesson added to the end of a course after launch. */
function addLesson(courseId: number, title: string) {
  const module = db
    .insert(schema.modules)
    .values({ courseId, title: "Added", position: 99 })
    .returning()
    .get();
  return db
    .insert(schema.lessons)
    .values({ moduleId: module.id, title, position: 1 })
    .returning()
    .get().id;
}

function watchAfterLaunch(lessonId: number, at: Date) {
  recordWatchEvent(db, at, {
    userId: base.user.id,
    lessonId,
    eventType: "progress",
    positionSeconds: 60,
  });
}

const triggersOf = (workflow: string) =>
  knock.triggers.filter((t) => t.workflow === workflow);

/** The key and due times of each inactive trigger, in order. */
const inactiveArmed = () =>
  triggersOf("inactive").map((t) => ({
    key: t.cancellationKey,
    first: t.data.first_due_at,
    second: t.data.second_due_at,
  }));

describe("Inactive at launch: passed due times count as used", () => {
  it("a Student last active 10 days ago at launch gets only the 21-day nudge", async () => {
    const enrollment = enrolBeforeLaunch(before(30 * DAY));
    const lastActive = before(10 * DAY);
    completedBeforeLaunch(lessonIds[0], before(12 * DAY));
    watchedBeforeLaunch(lessonIds[1], lastActive);

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers).toEqual([
      {
        workflow: "inactive",
        recipients: [
          {
            id: String(base.user.id),
            name: "Test User",
            email: "test@example.com",
          },
        ],
        actor: null,
        data: {
          occurred_at: iso(LAUNCH),
          url: `/courses/test-course/lessons/${lessonIds[1]}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          enrollment_id: String(enrollment.id),
          lesson_title: "Select",
          first_due_at: null,
          second_due_at: iso(after(11 * DAY)),
        },
        cancellationKey: `inactive:${enrollment.id}:1`,
        idempotencyKey: expect.any(String),
      },
    ]);
  });

  it("a Student last active 3 days ago at launch gets both nudges, from that activity", async () => {
    const enrollment = enrolBeforeLaunch(before(30 * DAY));
    watchedBeforeLaunch(lessonIds[0], before(3 * DAY));

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(inactiveArmed()).toEqual([
      {
        key: `inactive:${enrollment.id}:1`,
        first: iso(after(4 * DAY)),
        second: iso(after(18 * DAY)),
      },
    ]);
  });

  it("a Student last active 30 days ago gets no Inactive nudge, and none after coming back: both were used", async () => {
    enrolBeforeLaunch(before(60 * DAY));
    completedBeforeLaunch(lessonIds[0], before(30 * DAY));

    backfillMotivation(db, LAUNCH);
    await drain();
    expect(knock.triggers).toEqual([]);

    watchAfterLaunch(lessonIds[1], after(DAY));
    await drain(after(2 * DAY));
    expect(triggersOf("inactive")).toEqual([]);
  });

  it("a Student whose 7-day nudge passed before launch has one nudge left after coming back", async () => {
    const enrollment = enrolBeforeLaunch(before(30 * DAY));
    watchedBeforeLaunch(lessonIds[0], before(10 * DAY));

    backfillMotivation(db, LAUNCH);
    await drain();
    watchAfterLaunch(lessonIds[0], after(DAY));
    await drain(after(2 * DAY));

    expect(inactiveArmed()).toEqual([
      {
        key: `inactive:${enrollment.id}:1`,
        first: null,
        second: iso(after(11 * DAY)),
      },
      {
        key: `inactive:${enrollment.id}:2`,
        first: iso(after(8 * DAY)),
        second: null,
      },
    ]);
    expect(knock.cancels.map((c) => c.cancellationKey)).toEqual([
      `inactive:${enrollment.id}:1`,
    ]);
  });

  it("opening a lesson, or a watch event at 0 s, isn't activity", async () => {
    const enrollment = enrolBeforeLaunch(before(DAY));
    watchedBeforeLaunch(lessonIds[0], before(HOUR), 0);
    db.insert(schema.lessonProgress)
      .values({
        userId: base.user.id,
        lessonId: lessonIds[1],
        status: LessonProgressStatus.InProgress,
      })
      .run();

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers.map((t) => t.cancellationKey)).toEqual([
      `not-started:${enrollment.id}`,
    ]);
  });
});

describe("Not started at launch", () => {
  it("an Enrollment with no activity whose +3 d is still to come gets not-started, due at enrolledAt + 3 d", async () => {
    const enrollment = enrolBeforeLaunch(before(DAY));

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers).toEqual([
      {
        workflow: "not-started",
        recipients: [
          {
            id: String(base.user.id),
            name: "Test User",
            email: "test@example.com",
          },
        ],
        actor: null,
        data: {
          occurred_at: iso(LAUNCH),
          url: `/courses/test-course/lessons/${lessonIds[0]}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          enrollment_id: String(enrollment.id),
          lesson_title: "Intro",
          due_at: iso(after(2 * DAY)),
        },
        cancellationKey: `not-started:${enrollment.id}`,
        idempotencyKey: expect.any(String),
      },
    ]);
  });

  it("an Enrollment with no activity whose +3 d has passed gets nothing", async () => {
    enrolBeforeLaunch(before(5 * DAY));

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers).toEqual([]);
  });

  it("a Student who started gets Inactive, not Not started", async () => {
    enrolBeforeLaunch(before(DAY));
    watchedBeforeLaunch(lessonIds[0], before(HOUR));

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers.map((t) => t.workflow)).toEqual(["inactive"]);
  });
});

describe("Completed and halfway are stamped silently", () => {
  it("a Completed Enrollment gets no nudge and no course-completed", async () => {
    enrolBeforeLaunch(before(30 * DAY));
    lessonIds.forEach((lessonId, i) =>
      completedBeforeLaunch(lessonId, before((10 - i) * DAY))
    );

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers).toEqual([]);
  });

  it("an Enrollment at 100% stays Completed when a lesson is added after launch: finishing that one sends nothing", async () => {
    enrolBeforeLaunch(before(30 * DAY));
    lessonIds.forEach((lessonId) =>
      completedBeforeLaunch(lessonId, before(10 * DAY))
    );
    backfillMotivation(db, LAUNCH);
    const added = addLesson(base.course.id, "Window functions");

    completeLesson(db, after(DAY), {
      userId: base.user.id,
      lessonId: added,
    });
    await drain(after(2 * DAY));

    expect(knock.triggers).toEqual([]);
  });

  it("an Enrollment at or above 50% gets no halfway at launch or on its next completion, but course-completed when it finishes", async () => {
    const enrollment = enrolBeforeLaunch(before(30 * DAY));
    completedBeforeLaunch(lessonIds[0], before(3 * DAY));
    completedBeforeLaunch(lessonIds[1], before(2 * DAY));

    backfillMotivation(db, LAUNCH);
    completeLesson(db, after(DAY), {
      userId: base.user.id,
      lessonId: lessonIds[2],
    });
    await drain(after(2 * DAY));
    expect(triggersOf("halfway")).toEqual([]);

    completeLesson(db, after(3 * DAY), {
      userId: base.user.id,
      lessonId: lessonIds[3],
    });
    await drain(after(4 * DAY));
    expect(triggersOf("course-completed").map((t) => t.data)).toEqual([
      {
        occurred_at: iso(after(3 * DAY)),
        url: "/courses/test-course#rate",
        course_id: String(base.course.id),
        course_title: "Test Course",
        enrollment_id: String(enrollment.id),
        lesson_title: "Group by",
      },
    ]);
  });

  it("an Enrollment below 50% still gets halfway when it gets there after launch", async () => {
    enrolBeforeLaunch(before(30 * DAY));
    completedBeforeLaunch(lessonIds[0], before(2 * DAY));

    backfillMotivation(db, LAUNCH);
    completeLesson(db, after(DAY), {
      userId: base.user.id,
      lessonId: lessonIds[1],
    });
    await drain(after(2 * DAY));

    expect(triggersOf("halfway").map((t) => t.data.lesson_title)).toEqual([
      "Joins 101",
    ]);
  });

  it("a course with no lessons is never Completed: its first lesson, added and finished after launch, sends course-completed", async () => {
    const empty = db
      .insert(schema.courses)
      .values({
        title: "Empty Course",
        slug: "empty-course",
        description: "No lessons yet",
        salesCopy: "## Empty Course",
        instructorId: base.instructor.id,
        categoryId: base.category.id,
        status: schema.CourseStatus.Published,
      })
      .returning()
      .get();
    enrolBeforeLaunch(before(30 * DAY), base.user.id, empty.id);

    backfillMotivation(db, LAUNCH);
    const lesson = addLesson(empty.id, "Hello");
    completeLesson(db, after(DAY), { userId: base.user.id, lessonId: lesson });
    await drain(after(2 * DAY));

    expect(
      triggersOf("course-completed").map((t) => t.data.course_title)
    ).toEqual(["Empty Course"]);
  });

  it("stamping Completed sends nothing to the Instructor's Course Activity", async () => {
    enrolBeforeLaunch(before(DAY));
    lessonIds.forEach((lessonId) =>
      completedBeforeLaunch(lessonId, before(HOUR))
    );

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(knock.triggers).toEqual([]);
  });
});

describe("an Open Refund Request at launch", () => {
  it("arms nothing, and a decline after launch arms what's still to come", async () => {
    const enrollment = enrolBeforeLaunch(before(30 * DAY));
    watchedBeforeLaunch(lessonIds[0], before(3 * DAY));
    const purchase = db
      .insert(schema.purchases)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        amountPaid: 4900,
        country: "US",
        createdAt: iso(before(30 * DAY)),
      })
      .returning()
      .get();
    const request = db
      .insert(schema.refunds)
      .values({
        purchaseId: purchase.id,
        status: RefundStatus.Open,
        reason: "It was not what I expected.",
        requestedAt: iso(before(2 * DAY)),
      })
      .returning()
      .get();
    const platformAdmin = db
      .insert(schema.users)
      .values({
        name: "Pat Admin",
        email: "pat@example.com",
        role: schema.UserRole.Admin,
      })
      .returning()
      .get();

    backfillMotivation(db, LAUNCH);
    await drain();
    expect(knock.triggers).toEqual([]);

    declineRefundRequest(
      db,
      request.id,
      platformAdmin.id,
      "Past half way.",
      after(5 * DAY)
    );
    await drain(after(6 * DAY));

    expect(inactiveArmed()).toEqual([
      {
        key: `inactive:${enrollment.id}:2`,
        first: null,
        second: iso(after(18 * DAY)),
      },
    ]);
  });
});

describe("the backfill arms each Enrollment once", () => {
  it("running it again arms nothing more", async () => {
    enrolBeforeLaunch(before(DAY));
    const other = addStudent("Ben Ortiz");
    enrolBeforeLaunch(before(30 * DAY), other.id);
    watchedBeforeLaunch(lessonIds[0], before(3 * DAY), 30, other.id);

    backfillMotivation(db, LAUNCH);
    backfillMotivation(db, after(HOUR));
    await drain(after(2 * HOUR));

    expect(knock.triggers.map((t) => t.workflow)).toEqual([
      "not-started",
      "inactive",
    ]);
    expect(knock.cancels).toEqual([]);
  });

  it("leaves alone an Enrollment the module already armed", async () => {
    makeIndividualPurchase(db, before(HOUR), {
      buyerId: base.user.id,
      courseId: base.course.id,
      amountPaid: 4900,
      country: "US",
    });

    backfillMotivation(db, LAUNCH);
    await drain();

    expect(triggersOf("not-started")).toHaveLength(1);
    expect(knock.cancels).toEqual([]);
  });

  it("covers every Student in one run, and says what it did", async () => {
    for (const student of ["Ben Ortiz", "Cara Lin"].map(addStudent)) {
      enrolBeforeLaunch(before(DAY), student.id);
    }
    const finisher = addStudent("Dana Fox");
    enrolBeforeLaunch(before(30 * DAY), finisher.id);
    lessonIds.forEach((lessonId) =>
      completedBeforeLaunch(lessonId, before(40 * DAY), finisher.id)
    );
    const halfway = addStudent("Eli Moss");
    enrolBeforeLaunch(before(30 * DAY), halfway.id);
    completedBeforeLaunch(lessonIds[0], before(2 * DAY), halfway.id);
    completedBeforeLaunch(lessonIds[1], before(2 * DAY), halfway.id);

    const result = backfillMotivation(db, LAUNCH);
    await drain();

    expect(
      triggersOf("not-started")
        .map((t) => t.recipients[0]?.name)
        .sort()
    ).toEqual(["Ben Ortiz", "Cara Lin"]);
    expect(triggersOf("inactive").map((t) => t.recipients[0]?.name)).toEqual([
      "Eli Moss",
    ]);
    expect(result).toEqual({
      completed: 1,
      halfway: 2,
      active: 2,
      notStarted: 2,
      inactive: 1,
    });
  });
});
