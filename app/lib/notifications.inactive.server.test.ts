import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { deleteLesson } from "./curriculum.server";
import { makeIndividualPurchase } from "./enrollments.server";
import {
  completeLesson,
  markLessonInProgress,
  recordWatchEvent,
} from "./lesson-progress.server";
import {
  createFakeKnock,
  drainOutbox,
  KnockApiError,
  type FakeKnock,
} from "./notifications.server";

// Inactive (type 6): a Student with no Watched time and no lesson completed
// for 7 days gets a nudge, and once more at 21 days, then never again for
// that Enrollment. Activity re-arms it from the latest activity, at most once
// an hour, by cancelling generation n and triggering n+1. Due times that have
// passed count as used, and a used-up step goes as null.

type TestDb = ReturnType<typeof createTestDb>;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const ENROLLED = new Date("2026-12-01T12:00:00.000Z");
/** The first activity: a day after enrolling. */
const T0 = new Date("2026-12-02T12:00:00.000Z");

const after = (from: Date, ms: number) => new Date(from.getTime() + ms);
const iso = (date: Date) => date.toISOString();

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

/** Buys the course, and sends its not-started trigger. */
async function buy() {
  const { enrollment } = makeIndividualPurchase(db, ENROLLED, {
    buyerId: base.user.id,
    courseId: base.course.id,
    amountPaid: 4900,
    country: "US",
  });
  await drain(after(ENROLLED, HOUR));
  return enrollment;
}

function watch(lessonId: number, at: Date, positionSeconds = 30) {
  recordWatchEvent(db, at, {
    userId: base.user.id,
    lessonId,
    eventType: "progress",
    positionSeconds,
  });
}

function complete(lessonId: number, at: Date) {
  completeLesson(db, at, { userId: base.user.id, lessonId });
}

async function drain(at: Date) {
  await drainOutbox(db, at, knock);
  expect(knock.rejected).toEqual([]);
}

const inactiveTriggers = () =>
  knock.triggers.filter((t) => t.workflow === "inactive");
const inactiveCancels = () =>
  knock.cancels.filter((c) => c.workflow === "inactive");

/** The due times and key of each inactive trigger, in order. */
const armed = () =>
  inactiveTriggers().map((t) => ({
    key: t.cancellationKey,
    first: t.data.first_due_at,
    second: t.data.second_due_at,
  }));

const cancelled = () => inactiveCancels().map((c) => c.cancellationKey);

describe("the first activity arms Inactive (type 6)", () => {
  it("a lesson completion arms inactive from that moment, due at +7 d and +21 d, linking to the next incomplete lesson", async () => {
    const [intro, select] = addModule("Basics", ["Intro", "Select"]);
    addModule("More", ["Joins 101"]);
    const enrollment = await buy();
    complete(intro, T0);
    watch(select, after(T0, 5 * 60 * 1000));
    await drain(after(T0, HOUR));

    expect(inactiveTriggers()).toEqual([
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
          occurred_at: iso(T0),
          url: `/courses/test-course/lessons/${select}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          enrollment_id: String(enrollment.id),
          lesson_title: "Select",
          first_due_at: iso(after(T0, 7 * DAY)),
          second_due_at: iso(after(T0, 21 * DAY)),
        },
        cancellationKey: `inactive:${enrollment.id}:1`,
        idempotencyKey: expect.stringMatching(/^outbox-\d+$/),
      },
    ]);
    expect(inactiveCancels()).toEqual([]);
  });

  it("a Watched second arms it too, and the same activity cancels not-started first", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    watch(intro, T0);
    await drain(after(T0, HOUR));

    expect(knock.cancels.map((c) => c.cancellationKey)).toEqual([
      `not-started:${enrollment.id}`,
    ]);
    expect(armed()).toEqual([
      {
        key: `inactive:${enrollment.id}:1`,
        first: iso(after(T0, 7 * DAY)),
        second: iso(after(T0, 21 * DAY)),
      },
    ]);
  });

  it("a Student who never started gets no Inactive nudge, even after opening a lesson", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    await buy();
    markLessonInProgress(db, T0, { userId: base.user.id, lessonId: intro });
    watch(intro, T0, 0);
    await drain(after(T0, 30 * DAY));

    expect(inactiveTriggers()).toEqual([]);
  });
});

describe("later activity re-arms Inactive at most once an hour", () => {
  it("activity within the hour re-arms nothing; an hour on, it cancels generation 1 and triggers generation 2", async () => {
    const [intro] = addModule("Basics", ["Intro", "Select"]);
    const enrollment = await buy();
    watch(intro, T0);
    await drain(after(T0, 1000));

    for (const minutes of [10, 20, 30, 59]) {
      watch(intro, after(T0, minutes * 60 * 1000));
    }
    await drain(after(T0, 59 * 60 * 1000));
    expect(armed().map((a) => a.key)).toEqual([`inactive:${enrollment.id}:1`]);
    expect(cancelled()).toEqual([]);

    const T1 = after(T0, HOUR);
    watch(intro, T1);
    await drain(after(T1, 1000));

    expect(cancelled()).toEqual([`inactive:${enrollment.id}:1`]);
    expect(armed()).toEqual([
      {
        key: `inactive:${enrollment.id}:1`,
        first: iso(after(T0, 7 * DAY)),
        second: iso(after(T0, 21 * DAY)),
      },
      {
        key: `inactive:${enrollment.id}:2`,
        first: iso(after(T1, 7 * DAY)),
        second: iso(after(T1, 21 * DAY)),
      },
    ]);
  });

  it("every re-arm rotates the key: generation n is cancelled, n+1 triggered", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    for (const hours of [0, 1, 2, 3]) {
      watch(intro, after(T0, hours * HOUR));
      await drain(after(T0, hours * HOUR + 60 * 1000));
    }

    expect(armed().map((a) => a.key)).toEqual(
      [1, 2, 3, 4].map((n) => `inactive:${enrollment.id}:${n}`)
    );
    expect(cancelled()).toEqual(
      [1, 2, 3].map((n) => `inactive:${enrollment.id}:${n}`)
    );
  });

  it("a generation's cancel goes no sooner than 10 s after its trigger was sent", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    watch(intro, T0);
    const T1 = after(T0, HOUR);
    watch(intro, T1);

    await drain(after(T1, 1000));
    expect(armed().map((a) => a.key)).toEqual([`inactive:${enrollment.id}:1`]);
    expect(cancelled()).toEqual([]);

    await drain(after(T1, 11 * 1000));
    expect(cancelled()).toEqual([`inactive:${enrollment.id}:1`]);
    expect(armed().map((a) => a.key)).toEqual([
      `inactive:${enrollment.id}:1`,
      `inactive:${enrollment.id}:2`,
    ]);
  });
});

describe("the budget: at most two Inactive nudges per Enrollment", () => {
  it("a Student who comes back after one nudge, then goes quiet again, gets only the one remaining, at +7 d", async () => {
    const [intro] = addModule("Basics", ["Intro", "Select"]);
    const enrollment = await buy();
    watch(intro, T0);
    await drain(after(T0, 1000));

    // The 7-day nudge fired at T0 + 7 d; they come back a day later.
    const back = after(T0, 8 * DAY);
    watch(intro, back);
    await drain(after(back, 1000));

    expect(cancelled()).toEqual([`inactive:${enrollment.id}:1`]);
    expect(armed()).toEqual([
      {
        key: `inactive:${enrollment.id}:1`,
        first: iso(after(T0, 7 * DAY)),
        second: iso(after(T0, 21 * DAY)),
      },
      {
        key: `inactive:${enrollment.id}:2`,
        first: iso(after(back, 7 * DAY)),
        second: null,
      },
    ]);
  });

  it("once both are used, no further inactive trigger is ever sent", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    watch(intro, T0);
    await drain(after(T0, 1000));

    const back = after(T0, 8 * DAY);
    watch(intro, back);
    await drain(after(back, 1000));

    // Generation 2's only nudge fired at back + 7 d: the budget is spent.
    for (const days of [8, 9, 30, 60]) {
      const at = after(back, days * DAY);
      watch(intro, at);
      await drain(after(at, 1000));
    }

    expect(armed().map((a) => a.key)).toEqual([
      `inactive:${enrollment.id}:1`,
      `inactive:${enrollment.id}:2`,
    ]);
    expect(cancelled()).toEqual([`inactive:${enrollment.id}:1`]);
  });

  it("a Student quiet for 22 days used both nudges: coming back arms nothing", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    watch(intro, T0);
    await drain(after(T0, 1000));

    const back = after(T0, 22 * DAY);
    watch(intro, back);
    await drain(after(back, 1000));
    watch(intro, after(back, 8 * DAY));
    await drain(after(back, 8 * DAY + 1000));

    expect(armed().map((a) => a.key)).toEqual([`inactive:${enrollment.id}:1`]);
    expect(cancelled()).toEqual([]);
  });

  it("a nudge Knock failed to deliver still counts as used", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    knock.failNext(
      "trigger",
      new KnockApiError("Scripted failure: workflow missing", {
        status: 404,
        code: "workflow_missing",
      })
    );
    watch(intro, T0);
    await drain(after(T0, 1000));
    expect(armed()).toEqual([]);

    const back = after(T0, 8 * DAY);
    watch(intro, back);
    await drain(after(back, 1000));

    expect(armed()).toEqual([
      {
        key: `inactive:${enrollment.id}:2`,
        first: iso(after(back, 7 * DAY)),
        second: null,
      },
    ]);
  });
});

describe("Completed cancels the live generation", () => {
  it("completing the last lesson cancels it, and arms nothing new", async () => {
    const [intro, select] = addModule("Basics", ["Intro", "Select"]);
    const enrollment = await buy();
    complete(intro, T0);
    await drain(after(T0, 1000));

    const done = after(T0, 2 * DAY);
    complete(select, done);
    await drain(after(done, 1000));

    expect(armed().map((a) => a.key)).toEqual([`inactive:${enrollment.id}:1`]);
    expect(cancelled()).toEqual([`inactive:${enrollment.id}:1`]);
  });

  it("a lesson delete that completes the Enrollment cancels it", async () => {
    const [intro, select] = addModule("Basics", ["Intro", "Select"]);
    const enrollment = await buy();
    complete(intro, T0);
    await drain(after(T0, 1000));

    const later = after(T0, 2 * DAY);
    deleteLesson(db, later, { lessonId: select });
    await drain(after(later, 1000));

    expect(cancelled()).toEqual([`inactive:${enrollment.id}:1`]);
  });

  it("completing a one-lesson course as the first activity neither arms nor cancels inactive", async () => {
    const [intro] = addModule("Basics", ["Intro"]);
    const enrollment = await buy();
    complete(intro, T0);
    await drain(after(T0, 1000));

    expect(armed()).toEqual([]);
    expect(cancelled()).toEqual([]);
    expect(knock.cancels.map((c) => c.cancellationKey)).toEqual([
      `not-started:${enrollment.id}`,
    ]);
  });

  it("once the live generation has fully fired, Completed sends no cancel", async () => {
    const [intro, select] = addModule("Basics", ["Intro", "Select"]);
    await buy();
    complete(intro, T0);
    await drain(after(T0, 1000));

    const done = after(T0, 22 * DAY);
    complete(select, done);
    await drain(after(done, 1000));

    expect(cancelled()).toEqual([]);
  });
});
