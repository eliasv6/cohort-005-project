import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { deleteLesson } from "./curriculum.server";
import { claimSeat, makeIndividualPurchase } from "./enrollments.server";
import {
  completeLesson,
  markLessonInProgress,
  recordWatchEvent,
} from "./lesson-progress.server";
import {
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "./notifications.server";

// Not started (type 5): an Enrollment arms a nudge due 3 days after it was
// created, on Knock's cancellable delay. The Student's first activity (a
// Watched second or a lesson completion) cancels it, and so does Completed.

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DUE = new Date("2026-12-04T12:00:00.000Z");
const DRAIN = new Date("2026-12-01T13:00:00.000Z");
const DAY_LATER = new Date("2026-12-02T12:00:00.000Z");
const AFTER_DUE = new Date("2026-12-05T12:00:00.000Z");

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
});

let nextModulePosition = 1;

function addModule(title: string, lessonTitles: string[]) {
  const module = db
    .insert(schema.modules)
    .values({
      courseId: base.course.id,
      title,
      position: nextModulePosition++,
    })
    .returning()
    .get();
  return lessonTitles.map(
    (lessonTitle, i) =>
      db
        .insert(schema.lessons)
        .values({ moduleId: module.id, title: lessonTitle, position: i + 1 })
        .returning()
        .get().id
  );
}

function buy(at = NOW) {
  return makeIndividualPurchase(db, at, {
    buyerId: base.user.id,
    courseId: base.course.id,
    amountPaid: 4900,
    country: "US",
  }).enrollment;
}

function addSeat() {
  const teamAdmin = db
    .insert(schema.users)
    .values({
      name: "Team Admin",
      email: "team-admin@example.com",
      role: schema.UserRole.Student,
    })
    .returning()
    .get();
  const team = db.insert(schema.teams).values({}).returning().get();
  const purchase = db
    .insert(schema.purchases)
    .values({
      userId: teamAdmin.id,
      courseId: base.course.id,
      amountPaid: 7900,
      country: "US",
    })
    .returning()
    .get();
  return db
    .insert(schema.coupons)
    .values({
      teamId: team.id,
      courseId: base.course.id,
      code: `SEAT-${purchase.id}`,
      purchaseId: purchase.id,
    })
    .returning()
    .get();
}

const student = () => ({
  id: String(base.user.id),
  name: "Test User",
  email: "test@example.com",
});

function watch(lessonId: number, positionSeconds: number, at = DAY_LATER) {
  recordWatchEvent(db, at, {
    userId: base.user.id,
    lessonId,
    eventType: positionSeconds === 0 ? "play" : "progress",
    positionSeconds,
  });
}

const notStartedCancel = (enrollmentId: number) => ({
  workflow: "not-started",
  cancellationKey: `not-started:${enrollmentId}`,
  recipients: [String(base.user.id)],
});

// An Enrollment or a Completion also bumps the Instructor's Course Activity
// summary (type 12); these tests are about the Student's nudges only.
const nudgeTriggers = () =>
  knock.triggers.filter((t) => t.workflow !== "course-activity");

async function drain(at = DRAIN) {
  await drainOutbox(db, at, knock);
  expect(knock.rejected).toEqual([]);
}

describe("arming Not started (type 5)", () => {
  it("an Individual Purchase arms not-started, due 3 days after enrolling, linking to the first lesson", async () => {
    const [intro] = addModule("Basics", ["Intro", "Select"]);
    addModule("More", ["Joins 101"]);

    const enrollment = buy();
    await drain();

    expect(nudgeTriggers()).toEqual([
      {
        workflow: "not-started",
        recipients: [student()],
        actor: null,
        data: {
          occurred_at: NOW.toISOString(),
          url: `/courses/test-course/lessons/${intro}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          enrollment_id: String(enrollment.id),
          lesson_title: "Intro",
          due_at: DUE.toISOString(),
        },
        cancellationKey: `not-started:${enrollment.id}`,
        idempotencyKey: expect.stringMatching(/^outbox-\d+$/),
      },
    ]);
    expect(knock.cancels).toEqual([]);
  });

  it("claiming a Seat arms not-started for the Student who claimed it", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const seat = addSeat();

    const result = claimSeat(db, NOW, {
      code: seat.code,
      userId: base.user.id,
      userCountry: "US",
    });
    if (!result.ok) throw new Error(result.error);
    await drain();

    expect(nudgeTriggers()).toMatchObject([
      {
        workflow: "not-started",
        recipients: [student()],
        data: {
          url: `/courses/test-course/lessons/${intro}`,
          enrollment_id: String(result.enrollment.id),
          due_at: DUE.toISOString(),
        },
        cancellationKey: `not-started:${result.enrollment.id}`,
      },
    ]);
  });
});

describe("a course with no lessons", () => {
  it("arms nothing: there is no lesson to start with", async () => {
    buy();
    await drain();

    expect(nudgeTriggers()).toEqual([]);
  });
});

describe("the first activity cancels Not started", () => {
  it("a Watched second cancels it", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = buy();
    await drain();

    watch(intro, 12);
    await drain(DAY_LATER);

    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
  });

  it("a lesson completion cancels it", async () => {
    const [intro] = addModule("Basics", ["Intro", "Select"]);
    const enrollment = buy();
    await drain();

    completeLesson(db, DAY_LATER, { userId: base.user.id, lessonId: intro });
    await drain(DAY_LATER);

    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
  });

  it("opening a lesson page, or a video started but not played, doesn't count", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    buy();
    await drain();

    markLessonInProgress(db, DAY_LATER, {
      userId: base.user.id,
      lessonId: intro,
    });
    watch(intro, 0);
    await drain(DAY_LATER);

    expect(knock.cancels).toEqual([]);
  });

  it("only the first activity cancels it, and later activity sends no more not-started", async () => {
    const [intro, select] = addModule("Basics", ["Intro", "Select", "Joins"]);
    const enrollment = buy();
    await drain();

    watch(intro, 12);
    watch(intro, 22);
    completeLesson(db, DAY_LATER, { userId: base.user.id, lessonId: intro });
    watch(select, 5);
    await drain(DAY_LATER);

    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
    // The first activity also arms Inactive (its own tests cover that).
    expect(nudgeTriggers().map((t) => t.workflow)).toEqual([
      "not-started",
      "inactive",
    ]);
  });

  it("activity after the nudge fell due cancels nothing: it was already delivered", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    buy();
    await drain();

    watch(intro, 12, AFTER_DUE);
    await drain(AFTER_DUE);

    expect(knock.cancels).toEqual([]);
  });

  it("activity on another course leaves this Enrollment's nudge armed", async () => {
    addModule("Basics", ["Intro"]);
    buy();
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
    const otherModule = db
      .insert(schema.modules)
      .values({ courseId: other.id, title: "Other", position: 1 })
      .returning()
      .get();
    const otherLesson = db
      .insert(schema.lessons)
      .values({ moduleId: otherModule.id, title: "Elsewhere", position: 1 })
      .returning()
      .get();
    await drain();

    watch(otherLesson.id, 30);
    await drain(DAY_LATER);

    expect(knock.cancels).toEqual([]);
  });
});

describe("enrolling, then starting seconds later", () => {
  const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

  it("the cancel goes no sooner than 10 s after its trigger was sent", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = buy();
    watch(intro, 3, at(4));

    await drain(at(6));
    expect(nudgeTriggers().map((t) => t.workflow)).toEqual(["not-started"]);
    expect(knock.cancels).toEqual([]);

    await drain(at(15));
    expect(knock.cancels).toEqual([]);

    await drain(at(16));
    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
  });

  it("a trigger Knock refused at first still goes before its cancel", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = buy();
    watch(intro, 3, at(2));

    knock.failNext("trigger");
    await drain(at(5));
    expect(nudgeTriggers()).toEqual([]);
    expect(knock.cancels).toEqual([]);

    // The trigger retries 30 s after it failed; the cancel waits behind it.
    await drain(at(30));
    expect(knock.cancels).toEqual([]);

    await drain(at(35));
    expect(nudgeTriggers().map((t) => t.workflow)).toEqual(["not-started"]);
    expect(knock.cancels).toEqual([]);

    await drain(at(45));
    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
  });
});

describe("Completed cancels Not started", () => {
  it("an Enrollment Completed by a lesson delete, before any activity on it, cancels not-started", async () => {
    // Completions left from an earlier Enrollment (refunded, then bought
    // again) aren't activity on this one.
    const [intro, select] = addModule("Basics", ["Intro", "Select"]);
    db.insert(schema.lessonProgress)
      .values({
        userId: base.user.id,
        lessonId: intro,
        status: schema.LessonProgressStatus.Completed,
        completedAt: "2026-11-01T12:00:00.000Z",
      })
      .run();
    const enrollment = buy();
    await drain();

    deleteLesson(db, DAY_LATER, { lessonId: select });
    await drain(DAY_LATER);

    expect(nudgeTriggers().map((t) => t.workflow)).toEqual([
      "not-started",
      "course-completed",
    ]);
    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
  });

  it("completing the last lesson cancels not-started once, not twice", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = buy();
    await drain();

    completeLesson(db, DAY_LATER, { userId: base.user.id, lessonId: intro });
    await drain(DAY_LATER);

    expect(knock.cancels).toEqual([notStartedCancel(enrollment.id)]);
  });
});
