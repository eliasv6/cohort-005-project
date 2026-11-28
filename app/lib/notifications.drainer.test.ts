import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import {
  createFakeKnock,
  drainOutbox,
  countOutboxProblems,
  discardOutboxRow,
  KnockApiError,
  listOutboxProblems,
  retryOutboxRow,
  type FakeKnock,
} from "./notifications.server";
import {
  enqueueCancel,
  enqueueTrigger,
  type OutboxLane,
} from "./notifications/outbox.server";

// The drainer's delivery rules, seen through what reached the Knock fake.
// No Notification type uses a lane or a cancellation key yet, so these tests
// enqueue New Question rows directly through the lane API.

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function at(ms: number) {
  return new Date(NOW.getTime() + ms);
}

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Enqueues a valid New Question trigger, told apart by its question id. */
function trigger(
  questionId: number,
  options: { lane?: OutboxLane; cancellationKey?: string; at?: Date } = {}
) {
  db.transaction((tx) =>
    enqueueTrigger(tx, options.at ?? NOW, {
      workflow: "new-question",
      recipientIds: [base.instructor.id],
      actorId: base.user.id,
      data: {
        url: "/instructor/questions",
        course_id: String(base.course.id),
        course_title: "Test Course",
        lesson_id: "1",
        lesson_title: "Joins 101",
        question_id: String(questionId),
      },
      cancellationKey: options.cancellationKey,
      lane: options.lane,
    })
  );
}

function cancel(cancellationKey: string, options: { lane?: OutboxLane } = {}) {
  db.transaction((tx) =>
    enqueueCancel(tx, NOW, {
      workflow: "new-question",
      cancellationKey,
      recipientIds: [base.instructor.id],
      lane: options.lane,
    })
  );
}

function sentQuestionIds() {
  return knock.triggers.map((sent) => sent.data.question_id);
}

describe("lanes", () => {
  it("sends a lane's rows strictly in order, holding only the rows behind a failure", async () => {
    knock.failNext("trigger");
    trigger(1, { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1" });
    trigger(3, { lane: "enrollment:2" });
    trigger(4);

    await drainOutbox(db, NOW, knock);
    expect(sentQuestionIds()).toEqual(["3", "4"]);

    await drainOutbox(db, at(30 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["3", "4", "1", "2"]);
  });

  it("keeps rows with no lane independent of each other", async () => {
    knock.failNext("trigger");
    trigger(1);
    trigger(2);

    await drainOutbox(db, NOW, knock);

    expect(sentQuestionIds()).toEqual(["2"]);
  });
});

describe("cancels", () => {
  it("holds a cancel until 10 s after its key's trigger was sent, and the rows behind it", async () => {
    trigger(1, { lane: "enrollment:1", cancellationKey: "nudge:1" });
    cancel("nudge:1", { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1" });

    await drainOutbox(db, NOW, knock);
    await drainOutbox(db, at(9 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);
    expect(knock.cancels).toEqual([]);

    await drainOutbox(db, at(10 * SECOND), knock);
    expect(knock.cancels).toEqual([
      {
        workflow: "new-question",
        cancellationKey: "nudge:1",
        recipients: [String(base.instructor.id)],
      },
    ]);
    expect(sentQuestionIds()).toEqual(["1", "2"]);
  });

  it("times the hold from when the trigger was actually sent", async () => {
    knock.failNext("trigger");
    trigger(1, { lane: "enrollment:1", cancellationKey: "nudge:1" });
    cancel("nudge:1", { lane: "enrollment:1" });

    await drainOutbox(db, NOW, knock);
    await drainOutbox(db, at(30 * SECOND), knock);
    await drainOutbox(db, at(39 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);
    expect(knock.cancels).toEqual([]);

    await drainOutbox(db, at(40 * SECOND), knock);
    expect(knock.cancels).toHaveLength(1);
  });

  it("holds a cancel whose trigger is still waiting in another lane", async () => {
    knock.failNext("trigger");
    trigger(1, { lane: "enrollment:1", cancellationKey: "nudge:1" });
    cancel("nudge:1", { lane: "enrollment:2" });

    await drainOutbox(db, NOW, knock);
    expect(knock.cancels).toEqual([]);

    await drainOutbox(db, at(30 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);
    expect(knock.cancels).toEqual([]);

    await drainOutbox(db, at(40 * SECOND), knock);
    expect(knock.cancels).toHaveLength(1);
  });

  it("counts a cancel whose run is already gone as success", async () => {
    knock.failNext(
      "cancel",
      new KnockApiError("Not found", { status: 404, code: "not_found" })
    );
    trigger(1, { lane: "enrollment:1", cancellationKey: "nudge:1" });
    cancel("nudge:1", { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1" });

    await drainOutbox(db, NOW, knock);
    const result = await drainOutbox(db, at(10 * SECOND), knock);
    await drainOutbox(db, at(2 * 60 * MINUTE), knock);

    expect(result).toMatchObject({ sent: 2, failedAttempts: 0 });
    expect(sentQuestionIds()).toEqual(["1", "2"]);
    expect(knock.cancels).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("a trigger that reuses a cancelled key", () => {
  it("is held until 10 s after the cancel was sent, so the cancel can't overtake it", async () => {
    trigger(1, { lane: "enrollment:1", cancellationKey: "nudge:1" });
    await drainOutbox(db, NOW, knock);
    cancel("nudge:1", { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1", cancellationKey: "nudge:1" });

    await drainOutbox(db, at(20 * SECOND), knock);
    expect(knock.cancels).toHaveLength(1);
    await drainOutbox(db, at(29 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);

    await drainOutbox(db, at(30 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1", "2"]);
  });

  it("is held while that cancel is still waiting in another lane", async () => {
    knock.failNext("cancel");
    cancel("nudge:1", { lane: "enrollment:2" });
    trigger(1, { lane: "enrollment:1", cancellationKey: "nudge:1" });

    await drainOutbox(db, NOW, knock);
    expect(sentQuestionIds()).toEqual([]);

    await drainOutbox(db, at(30 * SECOND), knock);
    expect(knock.cancels).toHaveLength(1);
    expect(sentQuestionIds()).toEqual([]);

    await drainOutbox(db, at(40 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);
  });

  it("goes at once when the cancel failed for good, or when no cancel came before it", async () => {
    knock.failNext(
      "cancel",
      new KnockApiError("Bad request", { status: 400, code: "invalid" })
    );
    cancel("nudge:1");
    trigger(1, { cancellationKey: "nudge:1" });
    trigger(2, { cancellationKey: "nudge:2" });

    await drainOutbox(db, NOW, knock);

    expect(sentQuestionIds()).toEqual(["1", "2"]);
  });
});

/** Drains at each `nextAttemptAt` the drainer asks for, up to `times` times. */
async function drainAtEachAttempt(times: number, from = NOW) {
  const attemptsAt: Date[] = [];
  let now = from;
  for (let i = 0; i < times; i++) {
    attemptsAt.push(now);
    const result = await drainOutbox(db, now, knock);
    if (!result.nextAttemptAt) break;
    now = result.nextAttemptAt;
  }
  return attemptsAt;
}

function failTriggers(times: number, error?: KnockApiError) {
  for (let i = 0; i < times; i++) knock.failNext("trigger", error);
}

describe("retries", () => {
  it("backs off 30 s, 1 m, 2 m … capped at 1 h", async () => {
    failTriggers(9);
    trigger(1);

    const attemptsAt = await drainAtEachAttempt(10);

    const gaps = attemptsAt
      .slice(1)
      .map((time, i) => time.getTime() - attemptsAt[i].getTime());
    expect(gaps).toEqual([
      30 * SECOND,
      MINUTE,
      2 * MINUTE,
      4 * MINUTE,
      8 * MINUTE,
      16 * MINUTE,
      32 * MINUTE,
      HOUR,
      HOUR,
    ]);
    expect(sentQuestionIds()).toEqual(["1"]);
  });

  it("does not send a row before its backoff is up", async () => {
    failTriggers(2);
    trigger(1);

    await drainOutbox(db, NOW, knock);
    await drainOutbox(db, at(30 * SECOND), knock);
    await drainOutbox(db, at(90 * SECOND - 1), knock);
    expect(sentQuestionIds()).toEqual([]);

    await drainOutbox(db, at(90 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);
  });

  it.each([
    ["a network failure", new KnockApiError("fetch failed")],
    ["a timeout", new KnockApiError("Request timed out", { status: 408 })],
    ["a 5xx", new KnockApiError("Bad gateway", { status: 502 })],
  ])("retries %s", async (_, error) => {
    knock.failNext("trigger", error);
    trigger(1);

    await drainOutbox(db, NOW, knock);
    await drainOutbox(db, at(30 * SECOND), knock);

    expect(sentQuestionIds()).toEqual(["1"]);
  });

  it("logs every failed attempt as one structured console.error", async () => {
    failTriggers(2);
    trigger(1, { lane: "enrollment:1" });

    await drainOutbox(db, NOW, knock);
    await drainOutbox(db, at(30 * SECOND), knock);

    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenLastCalledWith(
      "[notifications] outbox attempt failed",
      expect.objectContaining({
        operation: "trigger",
        workflow: "new-question",
        lane: "enrollment:1",
        attempt: 2,
        status: 503,
        outcome: "retrying",
      })
    );
  });

  it("gives up after 7 days, and the lane carries on", async () => {
    // Attempts at 0, 30 s, 1 m 30 s … 1 h 3 m 30 s, then hourly. The first
    // one at or past 7 days is the 175th, at 7 d 0 h 3 m 30 s: Knock fails
    // all 175, and the row gives up on the last.
    failTriggers(175);
    trigger(1, { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1" });

    const attemptsAt = await drainAtEachAttempt(500);

    const gaveUpAt = attemptsAt[attemptsAt.length - 1];
    expect(attemptsAt).toHaveLength(175);
    expect(gaveUpAt).toEqual(at(7 * DAY + 3 * MINUTE + 30 * SECOND));
    expect(sentQuestionIds()).toEqual(["2"]);
    expect(listOutboxProblems(db, gaveUpAt)).toEqual([
      expect.objectContaining({
        status: "failed",
        lane: "enrollment:1",
        failedAt: gaveUpAt,
        lastError: "503 Scripted failure: service unavailable",
      }),
    ]);
  });
});

describe("permanent failures", () => {
  it.each([
    ["workflow_missing", 404],
    ["workflow_inactive", 422],
    ["invalid_params", 400],
  ])(
    "fails a row on %s at once, without blocking its lane",
    async (code, status) => {
      knock.failNext("trigger", new KnockApiError(code, { status, code }));
      trigger(1, { lane: "enrollment:1" });
      trigger(2, { lane: "enrollment:1" });

      await drainOutbox(db, NOW, knock);
      await drainOutbox(db, at(DAY), knock);

      expect(sentQuestionIds()).toEqual(["2"]);
      expect(listOutboxProblems(db, at(DAY))).toEqual([
        expect.objectContaining({
          status: "failed",
          failedAt: NOW,
          attempts: 1,
        }),
      ]);
    }
  );
});

describe("rate limits", () => {
  it("pauses the whole drainer until a 429's Retry-After", async () => {
    knock.failNext(
      "trigger",
      new KnockApiError("Too many requests", {
        status: 429,
        retryAfterMs: 60 * SECOND,
      })
    );
    trigger(1);
    trigger(2, { lane: "enrollment:1" });

    const first = await drainOutbox(db, NOW, knock);
    expect(first.nextAttemptAt).toEqual(at(60 * SECOND));

    await drainOutbox(db, at(59 * SECOND), knock);
    expect(sentQuestionIds()).toEqual([]);

    await drainOutbox(db, at(60 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1", "2"]);
  });
});

describe("the Platform Admin outbox page", () => {
  it("lists a row once it has been unsent for 15 minutes, with its error, lane, attempts and age", async () => {
    failTriggers(20);
    trigger(1, { lane: "enrollment:1" });
    await drainAtEachAttempt(5);

    expect(listOutboxProblems(db, at(15 * MINUTE - 1))).toEqual([]);
    expect(countOutboxProblems(db, at(15 * MINUTE - 1))).toBe(0);

    expect(listOutboxProblems(db, at(15 * MINUTE))).toEqual([
      {
        id: expect.any(Number),
        status: "stuck",
        operation: "trigger",
        workflow: "new-question",
        lane: "enrollment:1",
        attempts: 5,
        lastError: "503 Scripted failure: service unavailable",
        createdAt: NOW,
        ageMs: 15 * MINUTE,
        nextAttemptAt: at(15 * MINUTE + 30 * SECOND),
        failedAt: null,
      },
    ]);
    expect(countOutboxProblems(db, at(15 * MINUTE))).toBe(1);
  });

  it("does not list rows that were sent", async () => {
    trigger(1);
    await drainOutbox(db, NOW, knock);

    expect(listOutboxProblems(db, at(DAY))).toEqual([]);
  });

  it("Retry sends a failed row again from now", async () => {
    knock.failNext(
      "trigger",
      new KnockApiError("workflow_missing", {
        status: 404,
        code: "workflow_missing",
      })
    );
    trigger(1);
    await drainOutbox(db, NOW, knock);
    const [failed] = listOutboxProblems(db, at(DAY));

    retryOutboxRow(db, at(DAY), { rowId: failed.id });
    await drainOutbox(db, at(DAY), knock);

    expect(sentQuestionIds()).toEqual(["1"]);
    expect(countOutboxProblems(db, at(DAY))).toBe(0);
  });

  it("refuses to Retry a failed row once a later row on its lane was sent, so the lane never goes out of order", async () => {
    knock.failNext("trigger", new KnockApiError("bad", { status: 400 }));
    trigger(1, { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1" });
    await drainOutbox(db, NOW, knock);
    const [failed] = listOutboxProblems(db, at(MINUTE));

    expect(() => retryOutboxRow(db, at(MINUTE), { rowId: failed.id })).toThrow(
      "A later row on its lane has already been sent"
    );
    await drainOutbox(db, at(DAY), knock);

    expect(sentQuestionIds()).toEqual(["2"]);
    expect(listOutboxProblems(db, at(DAY))).toMatchObject([
      { id: failed.id, status: "failed" },
    ]);
  });

  it("lets a failed row on a lane be retried while nothing after it on the lane was sent", async () => {
    knock.failNext("trigger", new KnockApiError("bad", { status: 400 }));
    trigger(1, { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:2" });
    await drainOutbox(db, NOW, knock);
    const [failed] = listOutboxProblems(db, at(MINUTE));

    retryOutboxRow(db, at(MINUTE), { rowId: failed.id });
    await drainOutbox(db, at(MINUTE), knock);

    expect(sentQuestionIds()).toEqual(["2", "1"]);
  });

  it("Retry gives the row a fresh 7-day budget, with backoff starting over", async () => {
    failTriggers(175);
    trigger(1);
    await drainAtEachAttempt(500);
    const [gaveUp] = listOutboxProblems(db, at(8 * DAY));
    expect(gaveUp.status).toBe("failed");

    knock.failNext("trigger");
    retryOutboxRow(db, at(8 * DAY), { rowId: gaveUp.id });
    const retried = await drainOutbox(db, at(8 * DAY), knock);

    expect(retried).toMatchObject({
      failedAttempts: 1,
      nextAttemptAt: at(8 * DAY + 30 * SECOND),
    });
    expect(listOutboxProblems(db, at(8 * DAY))).toEqual([]);

    await drainOutbox(db, at(8 * DAY + 30 * SECOND), knock);
    expect(sentQuestionIds()).toEqual(["1"]);
  });

  it("Discard marks a stuck row failed so its lane carries on, and it leaves the page", async () => {
    failTriggers(20);
    trigger(1, { lane: "enrollment:1" });
    trigger(2, { lane: "enrollment:1" });
    await drainAtEachAttempt(5);
    const [stuck] = listOutboxProblems(db, at(20 * MINUTE));
    expect(stuck.status).toBe("stuck");

    discardOutboxRow(db, at(20 * MINUTE), { rowId: stuck.id });
    knock.clearFailures();
    await drainOutbox(db, at(20 * MINUTE), knock);
    await drainOutbox(db, at(30 * DAY), knock);

    expect(sentQuestionIds()).toEqual(["2"]);
    expect(listOutboxProblems(db, at(20 * MINUTE))).toEqual([]);
    expect(countOutboxProblems(db, at(20 * MINUTE))).toBe(0);
  });

  it("Discard dismisses a failed row from the page", async () => {
    knock.failNext("trigger", new KnockApiError("bad", { status: 400 }));
    trigger(1);
    await drainOutbox(db, NOW, knock);
    const [failed] = listOutboxProblems(db, at(MINUTE));

    discardOutboxRow(db, at(MINUTE), { rowId: failed.id });

    expect(listOutboxProblems(db, at(MINUTE))).toEqual([]);
  });

  it("refuses to Retry or Discard a row that was sent", async () => {
    trigger(1);
    await drainOutbox(db, NOW, knock);

    expect(() => retryOutboxRow(db, at(MINUTE), { rowId: 1 })).toThrow(
      "already been sent"
    );
    expect(() => discardOutboxRow(db, at(MINUTE), { rowId: 1 })).toThrow(
      "already been sent"
    );
  });
});
