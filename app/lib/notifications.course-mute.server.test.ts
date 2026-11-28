import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { makeIndividualPurchase } from "./enrollments.server";
import { completeLesson, recordWatchEvent } from "./lesson-progress.server";
import { approveRefundRequest, raiseRefundRequest } from "./refunds.server";
import {
  backfillMotivation,
  createFakeKnock,
  drainOutbox,
  getNotificationPreferences,
  updateNotificationPreferences,
  type FakeKnock,
} from "./notifications.server";
import { canMuteForCourse } from "./notifications/catalogue";

// The per-course Motivation mute. A Student mutes progress Notifications for
// one course from an Inbox row, and unmutes it from the settings card, both
// through PUT /api/notifications/preferences. Muting cancels the course's
// time-based nudges (Not started, type 5; Inactive, type 6) on the
// Enrollment's lane and stops halfway (7) and Course completed (9). Activity
// while muted still counts, but arms nothing. Unmuting re-arms from the real
// clocks, with any due time that passed while muted used up.

type TestDb = ReturnType<typeof createTestDb>;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ENROLLED = new Date("2026-12-01T12:00:00.000Z");
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);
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

function buy(at = ENROLLED) {
  return makeIndividualPurchase(db, at, {
    buyerId: base.user.id,
    courseId: base.course.id,
    amountPaid: 4900,
    country: "US",
  });
}

async function setCourseMute(
  muted: boolean,
  at: Date,
  courseId = base.course.id,
  userId = base.user.id
) {
  const response = await updateNotificationPreferences(
    db,
    userId,
    { kind: "course", courseId, muted },
    knock,
    at
  );
  return { status: response.status, body: await response.json() };
}

const mute = (at: Date) => setCourseMute(true, at);
const unmute = (at: Date) => setCourseMute(false, at);

async function read(userId: number) {
  const response = await getNotificationPreferences(db, userId, knock);
  return { status: response.status, body: await response.json() };
}

function watch(at: Date, lessonId = lessonIds[1]) {
  recordWatchEvent(db, at, {
    userId: base.user.id,
    lessonId,
    eventType: "progress",
    positionSeconds: 30,
  });
}

function complete(at: Date, lessonId: number) {
  completeLesson(db, at, { userId: base.user.id, lessonId });
}

async function drain(at: Date) {
  await drainOutbox(db, at, knock);
  expect(knock.rejected).toEqual([]);
}

const nudgeWorkflows = new Set(["not-started", "inactive"]);

/** Each nudge trigger's workflow, key and due times, in order. */
const nudgeTriggers = () =>
  knock.triggers
    .filter((t) => nudgeWorkflows.has(t.workflow))
    .map((t) => ({
      workflow: t.workflow,
      key: t.cancellationKey,
      ...("due_at" in t.data ? { dueAt: t.data.due_at } : {}),
      ...("first_due_at" in t.data
        ? { first: t.data.first_due_at, second: t.data.second_due_at }
        : {}),
    }));

const nudgeCancels = () =>
  knock.cancels
    .filter((c) => nudgeWorkflows.has(c.workflow))
    .map((c) => c.cancellationKey);

describe("muting a course", () => {
  it("cancels not-started on the Enrollment's lane", async () => {
    const { enrollment } = buy();
    await drain(after(ENROLLED, HOUR));

    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeCancels()).toEqual([`not-started:${enrollment.id}`]);
  });

  it("keeps the cancelled nudge out of the Inbox when its due time comes", async () => {
    buy();
    await drain(after(ENROLLED, HOUR));

    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));
    knock.endDelaysDueBy(after(ENROLLED, 4 * DAY));

    expect(knock.feed(String(base.user.id))).toEqual([]);
  });

  it("cancels inactive's live generation once the Student has started", async () => {
    const { enrollment } = buy();
    await drain(after(ENROLLED, MINUTE));
    watch(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, 2 * HOUR));

    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeCancels()).toEqual([
      `not-started:${enrollment.id}`,
      `inactive:${enrollment.id}:1`,
    ]);
  });

  it("sends no halfway and no Course completed for the muted course", async () => {
    buy();
    await mute(after(ENROLLED, HOUR));

    for (const lessonId of lessonIds) complete(after(ENROLLED, DAY), lessonId);
    await drain(after(ENROLLED, 2 * DAY));

    const sent = knock.triggers.map((t) => t.workflow);
    expect(sent).not.toContain("halfway");
    expect(sent).not.toContain("course-completed");
  });

  it("still tells the Instructor about the Completion in Course Activity", async () => {
    buy();
    await mute(after(ENROLLED, HOUR));

    for (const lessonId of lessonIds) complete(after(ENROLLED, DAY), lessonId);
    await drain(after(ENROLLED, 2 * DAY));

    const summaries = knock.triggers.filter(
      (t) => t.workflow === "course-activity"
    );
    expect(summaries.at(-1)?.data).toMatchObject({ completions: 1 });
  });

  it("leaves the Student's other courses alone", async () => {
    const other = db
      .insert(schema.courses)
      .values({
        title: "Advanced SQL",
        slug: "advanced-sql",
        description: "More SQL",
        salesCopy: "Go deeper.",
        instructorId: base.instructor.id,
        categoryId: base.category.id,
        status: schema.CourseStatus.Published,
      })
      .returning()
      .get();
    const otherModule = db
      .insert(schema.modules)
      .values({ courseId: other.id, title: "Deeper", position: 1 })
      .returning()
      .get();
    db.insert(schema.lessons)
      .values({ moduleId: otherModule.id, title: "Windows", position: 1 })
      .run();
    buy();
    const { enrollment: otherEnrollment } = makeIndividualPurchase(
      db,
      ENROLLED,
      {
        buyerId: base.user.id,
        courseId: other.id,
        amountPaid: 4900,
        country: "US",
      }
    );
    await drain(after(ENROLLED, HOUR));

    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeCancels()).toHaveLength(1);
    expect(nudgeCancels()).not.toContain(`not-started:${otherEnrollment.id}`);
  });

  it("muting a course that's already muted sends nothing more", async () => {
    buy();
    await drain(after(ENROLLED, HOUR));
    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    await mute(after(ENROLLED, 2 * DAY));
    await drain(after(ENROLLED, 2 * DAY + MINUTE));

    expect(nudgeCancels()).toHaveLength(1);
  });
});

describe("activity while a course is muted", () => {
  it("arms nothing", async () => {
    buy();
    await drain(after(ENROLLED, HOUR));
    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));
    const cancelsAtMute = nudgeCancels();

    watch(after(ENROLLED, 2 * DAY));
    complete(after(ENROLLED, 3 * DAY), lessonIds[0]);
    await drain(after(ENROLLED, 4 * DAY));

    expect(nudgeTriggers().map((t) => t.workflow)).toEqual(["not-started"]);
    expect(nudgeCancels()).toEqual(cancelsAtMute);
  });

  it("still counts: unmuting arms Inactive from it, and Not started stays done", async () => {
    const { enrollment } = buy();
    await drain(after(ENROLLED, MINUTE));
    await mute(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, HOUR + MINUTE));
    const watchedAt = after(ENROLLED, 2 * DAY);
    watch(watchedAt);

    await unmute(after(ENROLLED, 5 * DAY));
    await drain(after(ENROLLED, 5 * DAY + MINUTE));

    expect(nudgeTriggers()).toEqual([
      {
        workflow: "not-started",
        key: `not-started:${enrollment.id}`,
        dueAt: iso(after(ENROLLED, 3 * DAY)),
      },
      {
        workflow: "inactive",
        key: `inactive:${enrollment.id}:2`,
        first: iso(after(watchedAt, 7 * DAY)),
        second: iso(after(watchedAt, 21 * DAY)),
      },
    ]);
  });
});

describe("unmuting a course", () => {
  it("re-arms Not started with its original due time if it's still to come", async () => {
    const { enrollment } = buy();
    await drain(after(ENROLLED, MINUTE));
    await mute(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, HOUR + MINUTE));

    await unmute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    const notStarted = {
      workflow: "not-started",
      key: `not-started:${enrollment.id}`,
      dueAt: iso(after(ENROLLED, 3 * DAY)),
    };
    expect(nudgeTriggers()).toEqual([notStarted, notStarted]);
  });

  it("sends no Not started once its due time passed while muted", async () => {
    buy();
    await drain(after(ENROLLED, MINUTE));
    await mute(after(ENROLLED, HOUR));

    await unmute(after(ENROLLED, 4 * DAY));
    await drain(after(ENROLLED, 4 * DAY + MINUTE));

    expect(nudgeTriggers().map((t) => t.workflow)).toEqual(["not-started"]);
  });

  it("counts the Inactive due time that passed while muted as used, in a new generation", async () => {
    const { enrollment } = buy();
    const watchedAt = after(ENROLLED, HOUR);
    watch(watchedAt);
    await drain(after(ENROLLED, 2 * HOUR));
    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    await unmute(after(ENROLLED, 10 * DAY));
    await drain(after(ENROLLED, 10 * DAY + MINUTE));

    expect(nudgeTriggers().at(-1)).toEqual({
      workflow: "inactive",
      key: `inactive:${enrollment.id}:2`,
      first: null,
      second: iso(after(watchedAt, 21 * DAY)),
    });
  });

  it("sends nothing in a burst once every Inactive due time passed while muted", async () => {
    buy();
    watch(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, 2 * HOUR));
    await mute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));
    const triggersAtMute = nudgeTriggers();

    await unmute(after(ENROLLED, 30 * DAY));
    await drain(after(ENROLLED, 30 * DAY + MINUTE));

    expect(nudgeTriggers()).toEqual(triggersAtMute);
  });

  it("leaves a course that isn't muted alone", async () => {
    buy();
    await drain(after(ENROLLED, HOUR));

    await unmute(after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeTriggers()).toHaveLength(1);
    expect(nudgeCancels()).toEqual([]);
  });

  it("starts unmuted when the Student buys again after an approved refund", async () => {
    const admin = db
      .insert(schema.users)
      .values({
        name: "Pat Admin",
        email: "pat@example.com",
        role: schema.UserRole.Admin,
      })
      .returning()
      .get();
    const { purchase } = buy();
    await mute(after(ENROLLED, HOUR));
    const raised = raiseRefundRequest(
      db,
      purchase.id,
      base.user.id,
      "Not for me.",
      after(ENROLLED, DAY)
    );
    if (!raised.ok) throw new Error(raised.error);
    const approved = approveRefundRequest(
      db,
      raised.refundRequestId,
      admin.id,
      null,
      after(ENROLLED, 2 * DAY)
    );
    if (!approved.ok) throw new Error(approved.error);
    await drain(after(ENROLLED, 2 * DAY + MINUTE));

    const again = after(ENROLLED, 5 * DAY);
    const { enrollment } = buy(again);
    await drain(after(again, MINUTE));

    expect(nudgeTriggers().at(-1)).toEqual({
      workflow: "not-started",
      key: `not-started:${enrollment.id}`,
      dueAt: iso(after(again, 3 * DAY)),
    });
    expect((await read(base.user.id)).body.courses).toEqual([]);
  });

  it("sends halfway for what's reached after unmuting", async () => {
    buy();
    await mute(after(ENROLLED, HOUR));
    await unmute(after(ENROLLED, 2 * HOUR));

    complete(after(ENROLLED, DAY), lessonIds[0]);
    complete(after(ENROLLED, DAY), lessonIds[1]);
    await drain(after(ENROLLED, 2 * DAY));

    expect(knock.triggers.map((t) => t.workflow)).toContain("halfway");
  });
});

describe("muting the Your progress category", () => {
  // Category mutes live in Knock, which re-reads preferences when a delay
  // ends. Cadence cancels nothing for them.
  async function setCategoryMute(muted: boolean) {
    await updateNotificationPreferences(
      db,
      base.user.id,
      { kind: "category", category: "motivation", muted },
      knock
    );
  }

  const inbox = () =>
    knock.feed(String(base.user.id)).map((message) => message.workflow);

  it("suppresses a nudge that falls due while it's muted, without cancelling it", async () => {
    buy();
    await drain(after(ENROLLED, MINUTE));

    await setCategoryMute(true);
    knock.endDelaysDueBy(after(ENROLLED, 3 * DAY + MINUTE));

    expect(inbox()).toEqual([]);
    expect(nudgeCancels()).toEqual([]);
  });

  it("delivers a nudge that falls due after unmuting", async () => {
    buy();
    await drain(after(ENROLLED, MINUTE));

    await setCategoryMute(true);
    await setCategoryMute(false);
    knock.endDelaysDueBy(after(ENROLLED, 3 * DAY + MINUTE));

    expect(inbox()).toEqual(["not-started"]);
  });

  it("drops Inactive's step that fell due while muted and delivers the one after", async () => {
    buy();
    await drain(after(ENROLLED, MINUTE));
    watch(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, 2 * HOUR));

    await setCategoryMute(true);
    knock.endDelaysDueBy(after(ENROLLED, 8 * DAY + HOUR));
    await setCategoryMute(false);
    knock.endDelaysDueBy(after(ENROLLED, 22 * DAY + HOUR));

    expect(inbox()).toEqual(["inactive"]);
  });
});

describe("the Motivation backfill and course mutes", () => {
  it("arms nothing for a muted Enrollment, and unmuting arms what's still to come", async () => {
    const enrolledAt = ENROLLED;
    const launch = after(ENROLLED, DAY);
    const enrollment = db
      .insert(schema.enrollments)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        enrolledAt: iso(enrolledAt),
        motivationMuted: true,
      })
      .returning()
      .get();

    backfillMotivation(db, launch);
    await drain(after(launch, MINUTE));
    expect(nudgeTriggers()).toEqual([]);

    await unmute(after(launch, HOUR));
    await drain(after(launch, HOUR + MINUTE));
    expect(nudgeTriggers()).toEqual([
      {
        workflow: "not-started",
        key: `not-started:${enrollment.id}`,
        dueAt: iso(after(enrolledAt, 3 * DAY)),
      },
    ]);
  });
});

describe("the preferences routes and course mutes", () => {
  it("lists the muted courses beside the category mutes", async () => {
    buy();

    const muted = await mute(after(ENROLLED, HOUR));

    const expected = {
      status: 200,
      body: {
        categories: [
          { category: "discussion", muted: false },
          { category: "motivation", muted: false },
          { category: "courses", muted: false },
        ],
        courses: [{ courseId: base.course.id, title: base.course.title }],
      },
    };
    expect(muted).toEqual(expected);
    expect(await read(base.user.id)).toEqual(expected);
  });

  it("drops a course from the list once it's unmuted", async () => {
    buy();
    await mute(after(ENROLLED, HOUR));

    const unmuted = await unmute(after(ENROLLED, DAY));

    expect(unmuted.body.courses).toEqual([]);
    expect((await read(base.user.id)).body.courses).toEqual([]);
  });

  it("writes nothing to Knock's preferences for a course mute", async () => {
    buy();

    await mute(after(ENROLLED, HOUR));

    expect(knock.preferenceWrites).toEqual([]);
  });

  it("lets an Instructor with an Enrollment mute that course", async () => {
    makeIndividualPurchase(db, ENROLLED, {
      buyerId: base.instructor.id,
      courseId: base.course.id,
      amountPaid: 4900,
      country: "US",
    });

    const muted = await setCourseMute(
      true,
      after(ENROLLED, HOUR),
      base.course.id,
      base.instructor.id
    );

    expect(muted.body.courses).toEqual([
      { courseId: base.course.id, title: base.course.title },
    ]);
  });

  it("lets an Instructor unmute a course they muted, which the settings card lists for them", async () => {
    makeIndividualPurchase(db, ENROLLED, {
      buyerId: base.instructor.id,
      courseId: base.course.id,
      amountPaid: 4900,
      country: "US",
    });
    await setCourseMute(
      true,
      after(ENROLLED, HOUR),
      base.course.id,
      base.instructor.id
    );
    expect((await read(base.instructor.id)).body.courses).toEqual([
      { courseId: base.course.id, title: base.course.title },
    ]);

    const unmuted = await setCourseMute(
      false,
      after(ENROLLED, DAY),
      base.course.id,
      base.instructor.id
    );

    expect(unmuted.body.courses).toEqual([]);
  });

  it("refuses a course the user has no Enrollment on, and arms nothing", async () => {
    await expect(mute(after(ENROLLED, HOUR))).rejects.toMatchObject({
      init: { status: 400 },
    });
    await drain(after(ENROLLED, DAY));

    expect(knock.cancels).toEqual([]);
  });

  it("refuses a course id that isn't a positive whole number", async () => {
    for (const courseId of [0, -1, 1.5, "1"]) {
      await expect(
        updateNotificationPreferences(
          db,
          base.user.id,
          { kind: "course", courseId, muted: true },
          knock,
          ENROLLED
        )
      ).rejects.toMatchObject({ init: { status: 400 } });
    }
  });

  it("answers 502 and mutes nothing when Knock can't be read", async () => {
    buy();
    await drain(after(ENROLLED, MINUTE));
    knock.failNext("getCategoryPreferences");

    await expect(mute(after(ENROLLED, HOUR))).rejects.toMatchObject({
      init: { status: 502 },
    });
    await drain(after(ENROLLED, DAY));

    expect(nudgeCancels()).toEqual([]);
    expect((await read(base.user.id)).body.courses).toEqual([]);
  });

  it("returns 204 without Knock keys and 401 without a user, muting nothing", async () => {
    buy();
    const body = { kind: "course", courseId: base.course.id, muted: true };

    const response = await updateNotificationPreferences(
      db,
      base.user.id,
      body,
      null,
      ENROLLED
    );
    await expect(
      updateNotificationPreferences(db, null, body, knock, ENROLLED)
    ).rejects.toMatchObject({ init: { status: 401 } });

    expect(response.status).toBe(204);
    expect((await read(base.user.id)).body.courses).toEqual([]);
  });
});

describe("which Inbox rows offer Mute this course", () => {
  it("is Not started, Inactive and halfway only", () => {
    const offered = [
      "question-answered",
      "new-reply",
      "new-material",
      "refund-request-decided",
      "not-started",
      "inactive",
      "halfway",
      "course-completed",
      "new-question",
      "instructor-new-reply",
      "course-activity",
      "not-a-workflow",
    ].filter(canMuteForCourse);

    expect(offered).toEqual(["not-started", "inactive", "halfway"]);
  });
});
