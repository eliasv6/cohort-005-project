import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { UserRole } from "~/db/schema";
import { makeIndividualPurchase } from "./enrollments.server";
import { completeLesson, recordWatchEvent } from "./lesson-progress.server";
import {
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "./notifications.server";
import { postComment } from "./comments.server";
import {
  approveRefundRequest,
  declineRefundRequest,
  raiseRefundRequest,
} from "./refunds.server";

// The Refund hold: while a Student has an Open Refund Request on an
// Individual Purchase, Cadence holds back that course's time-based nudges
// (Not started, type 5, and Inactive, type 6). Raising the request cancels
// them; a decline re-arms them from the real clocks, with any due time that
// passed while the request was Open used up; an approval deletes the
// Enrollment, so they stay cancelled. Everything else keeps arriving.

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
let platformAdmin: typeof schema.users.$inferSelect;
let lessonIds: number[];

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
  platformAdmin = db
    .insert(schema.users)
    .values({
      name: "Pat Admin",
      email: "pat@example.com",
      role: UserRole.Admin,
    })
    .returning()
    .get();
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

function buySeatsFor(buyerId: number) {
  const team = db.insert(schema.teams).values({}).returning().get();
  const purchase = db
    .insert(schema.purchases)
    .values({
      userId: buyerId,
      courseId: base.course.id,
      amountPaid: 7900,
      createdAt: iso(ENROLLED),
    })
    .returning()
    .get();
  db.insert(schema.coupons)
    .values({
      teamId: team.id,
      courseId: base.course.id,
      code: `SEAT-${purchase.id}`,
      purchaseId: purchase.id,
    })
    .run();
  return purchase;
}

function raise(purchaseId: number, at: Date) {
  const result = raiseRefundRequest(
    db,
    purchaseId,
    base.user.id,
    "It was not what I expected.",
    at
  );
  if (!result.ok) throw new Error(result.error);
  return result.refundRequestId;
}

function decline(refundRequestId: number, at: Date) {
  const result = declineRefundRequest(
    db,
    refundRequestId,
    platformAdmin.id,
    "Past half way.",
    at
  );
  if (!result.ok) throw new Error(result.error);
}

function approve(refundRequestId: number, at: Date) {
  const result = approveRefundRequest(
    db,
    refundRequestId,
    platformAdmin.id,
    null,
    at
  );
  if (!result.ok) throw new Error(result.error);
}

function watch(at: Date, lessonId = lessonIds[1]) {
  recordWatchEvent(db, at, {
    userId: base.user.id,
    lessonId,
    eventType: "progress",
    positionSeconds: 30,
  });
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

describe("raising a Refund Request holds the nudges back", () => {
  it("raising one on an Individual Purchase cancels not-started on the Enrollment's lane", async () => {
    const { purchase, enrollment } = buy();
    await drain(after(ENROLLED, HOUR));

    raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeCancels()).toEqual([`not-started:${enrollment.id}`]);
  });

  it("raising one after the Student started cancels inactive's live generation", async () => {
    const { purchase, enrollment } = buy();
    await drain(after(ENROLLED, MINUTE));
    watch(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, 2 * HOUR));
    expect(nudgeCancels()).toEqual([`not-started:${enrollment.id}`]);

    raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeCancels()).toEqual([
      `not-started:${enrollment.id}`,
      `inactive:${enrollment.id}:1`,
    ]);
  });

  it("a Team Licence holds nothing back, even for a buyer who is also enrolled", async () => {
    buy();
    await drain(after(ENROLLED, HOUR));
    const licence = buySeatsFor(base.user.id);

    raise(licence.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    expect(nudgeCancels()).toEqual([]);
  });

  it("activity while the request is Open arms nothing", async () => {
    const { purchase } = buy();
    await drain(after(ENROLLED, HOUR));
    raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));
    const cancelsAtRaise = nudgeCancels();

    watch(after(ENROLLED, 2 * DAY));
    completeLesson(db, after(ENROLLED, 3 * DAY), {
      userId: base.user.id,
      lessonId: lessonIds[0],
    });
    await drain(after(ENROLLED, 4 * DAY));

    expect(nudgeTriggers().map((t) => t.workflow)).toEqual(["not-started"]);
    expect(nudgeCancels()).toEqual(cancelsAtRaise);
  });

  it("Discussion Notifications and halfway keep arriving while the request is Open", async () => {
    const { purchase } = buy();
    raise(purchase.id, after(ENROLLED, HOUR));
    const at = after(ENROLLED, DAY);
    const question = postComment(db, at, {
      authorId: base.user.id,
      lessonId: lessonIds[0],
      parentId: null,
      body: "How do joins work?",
    });
    postComment(db, after(at, MINUTE), {
      authorId: base.instructor.id,
      lessonId: lessonIds[0],
      parentId: question.id,
      body: "Like this.",
    });
    for (const lessonId of lessonIds.slice(0, 2)) {
      completeLesson(db, after(at, 2 * MINUTE), {
        userId: base.user.id,
        lessonId,
      });
    }
    await drain(after(at, HOUR));

    expect(knock.triggers.map((t) => t.workflow)).toEqual(
      expect.arrayContaining(["new-question", "question-answered", "halfway"])
    );
  });

  it("Course completed keeps arriving while the request is Open", async () => {
    const { purchase } = buy();
    raise(purchase.id, after(ENROLLED, HOUR));
    for (const lessonId of lessonIds) {
      completeLesson(db, after(ENROLLED, DAY), {
        userId: base.user.id,
        lessonId,
      });
    }
    await drain(after(ENROLLED, 2 * DAY));

    expect(knock.triggers.map((t) => t.workflow)).toContain("course-completed");
  });
});

describe("a decline seconds after the raise", () => {
  const SECOND = 1000;

  it("holds the re-armed not-started until 10 s after the raise's cancel was sent, since it reuses the key", async () => {
    const { purchase, enrollment } = buy();
    await drain(after(ENROLLED, MINUTE));
    const raisedAt = after(ENROLLED, DAY);
    const refundRequestId = raise(purchase.id, raisedAt);
    decline(refundRequestId, after(raisedAt, 2 * SECOND));

    await drain(after(raisedAt, 3 * SECOND));
    expect(nudgeCancels()).toEqual([`not-started:${enrollment.id}`]);
    expect(nudgeTriggers()).toHaveLength(1);

    await drain(after(raisedAt, 12 * SECOND));
    expect(nudgeTriggers()).toHaveLength(1);

    await drain(after(raisedAt, 13 * SECOND));
    expect(nudgeTriggers()).toEqual([
      expect.objectContaining({ key: `not-started:${enrollment.id}` }),
      expect.objectContaining({ key: `not-started:${enrollment.id}` }),
    ]);
  });
});

describe("a decline re-arms the nudges from the real clocks", () => {
  it("re-arms not-started, still due 3 days after enrolling, when that hasn't passed", async () => {
    const { purchase, enrollment } = buy();
    await drain(after(ENROLLED, HOUR));
    const refundRequestId = raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    decline(refundRequestId, after(ENROLLED, 2 * DAY));
    await drain(after(ENROLLED, 2 * DAY + MINUTE));

    const due = iso(after(ENROLLED, 3 * DAY));
    const key = `not-started:${enrollment.id}`;
    expect(nudgeTriggers()).toEqual([
      { workflow: "not-started", key, dueAt: due },
      { workflow: "not-started", key, dueAt: due },
    ]);
    expect(nudgeCancels()).toEqual([key]);
  });

  it("sends no not-started when its due time passed while the request was Open", async () => {
    const { purchase } = buy();
    await drain(after(ENROLLED, HOUR));
    const refundRequestId = raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    decline(refundRequestId, after(ENROLLED, 5 * DAY));
    await drain(after(ENROLLED, 5 * DAY + MINUTE));

    expect(nudgeTriggers().map((t) => t.workflow)).toEqual(["not-started"]);
  });

  it("re-arms inactive as a new generation, with the step that fell due while Open used up", async () => {
    const { purchase, enrollment } = buy();
    const t0 = after(ENROLLED, HOUR);
    watch(t0);
    await drain(after(t0, MINUTE));
    const refundRequestId = raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    decline(refundRequestId, after(ENROLLED, 10 * DAY));
    await drain(after(ENROLLED, 10 * DAY + MINUTE));

    expect(nudgeTriggers().filter((t) => t.workflow === "inactive")).toEqual([
      {
        workflow: "inactive",
        key: `inactive:${enrollment.id}:1`,
        first: iso(after(t0, 7 * DAY)),
        second: iso(after(t0, 21 * DAY)),
      },
      {
        workflow: "inactive",
        key: `inactive:${enrollment.id}:2`,
        first: null,
        second: iso(after(t0, 21 * DAY)),
      },
    ]);
  });

  it("sends no inactive when every step fell due while the request was Open", async () => {
    const { purchase } = buy();
    watch(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, 2 * HOUR));
    const refundRequestId = raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));

    decline(refundRequestId, after(ENROLLED, 30 * DAY));
    await drain(after(ENROLLED, 30 * DAY + MINUTE));

    expect(
      nudgeTriggers().filter((t) => t.workflow === "inactive")
    ).toHaveLength(1);
  });

  it("re-arms inactive from activity during the hold, counting a step that fell due before it as used", async () => {
    const { purchase, enrollment } = buy();
    const t0 = after(ENROLLED, HOUR);
    watch(t0);
    await drain(after(t0, MINUTE));
    const refundRequestId = raise(purchase.id, after(ENROLLED, DAY));
    const backAt = after(t0, 9 * DAY);
    watch(backAt);
    await drain(after(backAt, MINUTE));
    expect(
      nudgeTriggers().filter((t) => t.workflow === "inactive")
    ).toHaveLength(1);

    decline(refundRequestId, after(backAt, DAY));
    await drain(after(backAt, DAY + MINUTE));

    expect(nudgeTriggers().filter((t) => t.workflow === "inactive")).toEqual([
      expect.objectContaining({ key: `inactive:${enrollment.id}:1` }),
      {
        workflow: "inactive",
        key: `inactive:${enrollment.id}:3`,
        first: iso(after(backAt, 7 * DAY)),
        second: null,
      },
    ]);
  });
});

describe("an approval stops the nudges for good", () => {
  it("deletes the Enrollment, so nothing is re-armed, and buying again arms a fresh not-started", async () => {
    const first = buy();
    await drain(after(ENROLLED, MINUTE));
    watch(after(ENROLLED, HOUR));
    await drain(after(ENROLLED, 2 * HOUR));
    const refundRequestId = raise(first.purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));
    const before = { triggers: nudgeTriggers(), cancels: nudgeCancels() };

    approve(refundRequestId, after(ENROLLED, 2 * DAY));
    await drain(after(ENROLLED, 2 * DAY + MINUTE));
    expect(nudgeTriggers()).toEqual(before.triggers);
    expect(nudgeCancels()).toEqual(before.cancels);

    const boughtAgain = after(ENROLLED, 3 * DAY);
    const second = buy(boughtAgain);
    await drain(after(boughtAgain, MINUTE));

    expect(second.enrollment.id).not.toBe(first.enrollment.id);
    expect(nudgeTriggers().slice(before.triggers.length)).toEqual([
      {
        workflow: "not-started",
        key: `not-started:${second.enrollment.id}`,
        dueAt: iso(after(boughtAgain, 3 * DAY)),
      },
    ]);
  });

  it("re-arms an Enrollment the Student keeps through a Claimed Seat", async () => {
    const { purchase, enrollment } = buy();
    await drain(after(ENROLLED, MINUTE));
    // The Student also holds a Seat someone else's Team Licence granted.
    buySeatsFor(platformAdmin.id);
    db.update(schema.coupons)
      .set({ redeemedByUserId: base.user.id, redeemedAt: iso(ENROLLED) })
      .run();
    const refundRequestId = raise(purchase.id, after(ENROLLED, DAY));
    await drain(after(ENROLLED, DAY + MINUTE));
    expect(nudgeCancels()).toEqual([`not-started:${enrollment.id}`]);

    approve(refundRequestId, after(ENROLLED, 2 * DAY));
    await drain(after(ENROLLED, 2 * DAY + MINUTE));

    expect(nudgeTriggers()).toEqual([
      expect.objectContaining({ key: `not-started:${enrollment.id}` }),
      expect.objectContaining({ key: `not-started:${enrollment.id}` }),
    ]);
  });
});
