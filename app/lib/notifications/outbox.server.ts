import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  min,
  or,
  sql,
} from "drizzle-orm";
import { notificationOutbox, OutboxOperation, users } from "~/db/schema";
import type { Db, Queryable } from "~/db/types";
import { isWorkflowKey, type TriggerData, type WorkflowKey } from "./catalogue";
import {
  courseActivityHeldUntil,
  isSupersededCourseActivity,
  sendCourseActivity,
} from "./course-activity-send.server";
import {
  KnockApiError,
  type KnockTransport,
  type KnockUser,
} from "./transport.server";

// ─── The outbox and its drainer ───
// Event functions write one row per Knock call inside the caller's
// transaction, so the row commits or rolls back with the event. The drainer
// sends rows after commit. The request never waits for Knock, and a Knock
// failure leaves the row waiting for the next attempt.
//
// Delivery rules (spec #22, "Outbox drainer"):
// - Rows on a lane go strictly in order: only a lane's oldest unsent row may
//   go. Rows with no lane are independent. A failed row is no longer unsent,
//   so it never blocks its lane.
// - A cancel waits until at least 10 s after its key's trigger was sent.
//   The other way round too: a trigger that reuses a cancelled key (Not
//   started re-armed after a declined Refund Request) waits until 10 s after
//   that cancel was sent, since Knock may let a cancel overtake a later
//   trigger with its key.
// - A bulk archive waits until 10 s after every trigger it would archive was
//   sent, and never goes before one of them that is still unsent.
// - A Course Activity send waits 10 s after the previous one on its lane, and
//   one with a later bump waiting behind it is skipped (merged).
// - Retryable errors (network, timeout, 5xx, 429) back off 30 s, 1 m, 2 m …
//   capped at 1 h, and the row gives up 7 days after it was created (or
//   retried by a Platform Admin). Any other error fails the row at once.
// - A 429 pauses the whole drainer until its Retry-After.
// - The server drainer makes about 10 Knock calls a second.

type OutboxRow = typeof notificationOutbox.$inferSelect;

const SECOND_MS = 1000;
const HOUR_MS = 60 * 60 * SECOND_MS;
const BACKOFF_START_MS = 30 * SECOND_MS;
const BACKOFF_CAP_MS = HOUR_MS;
const RETRY_BUDGET_MS = 7 * 24 * HOUR_MS;
const KEY_HOLD_MS = 10 * SECOND_MS;
/** How long a 429 without a Retry-After pauses the drainer. */
const RATE_LIMIT_PAUSE_MS = SECOND_MS;
/** The server drainer's gap between Knock calls: about 10 a second. */
const PACE_MS = 100;

// ─── Lanes ───

/**
 * A lane: rows on one lane go strictly in order. Use the Enrollment's lane
 * for its nudges and their cancels, and the course's lane for Course Activity.
 */
export type OutboxLane = `enrollment:${number}` | `course-activity:${number}`;

export function enrollmentLane(enrollmentId: number): OutboxLane {
  return `enrollment:${enrollmentId}`;
}

export function courseActivityLane(courseId: number): OutboxLane {
  return `course-activity:${courseId}`;
}

// ─── Enqueueing ───

export type EnqueueTrigger<K extends WorkflowKey> = {
  workflow: K;
  recipientIds: number[];
  actorId: number | null;
  /** Everything but `occurred_at`, which is the row's creation time. */
  data: Omit<TriggerData<K>, "occurred_at">;
  cancellationKey?: string;
  lane?: OutboxLane;
};

/**
 * Writes a trigger row in the caller's transaction and nudges the drainer.
 * A trigger whose cancellation key was cancelled earlier is sent no sooner
 * than 10 s after that cancel, so the cancel can't overtake it.
 */
export function enqueueTrigger<K extends WorkflowKey>(
  tx: Queryable,
  now: Date,
  trigger: EnqueueTrigger<K>
) {
  tx.insert(notificationOutbox)
    .values({
      operation: OutboxOperation.Trigger,
      workflow: trigger.workflow,
      recipients: trigger.recipientIds,
      actorId: trigger.actorId,
      data: trigger.data,
      cancellationKey: trigger.cancellationKey ?? null,
      lane: trigger.lane ?? null,
      createdAt: now.toISOString(),
    })
    .run();
  nudgeDrainer();
}

export type EnqueueCancel = {
  workflow: WorkflowKey;
  cancellationKey: string;
  /** Whose runs to cancel. Omit to cancel for everyone on the key. */
  recipientIds?: number[];
  /** The lane of the trigger it cancels, so it can't overtake it. */
  lane?: OutboxLane;
};

/**
 * Writes a cancel row in the caller's transaction and nudges the drainer.
 * It is sent no sooner than 10 s after the trigger with the same workflow
 * and cancellation key, and a run that is already gone counts as cancelled.
 */
export function enqueueCancel(tx: Queryable, now: Date, cancel: EnqueueCancel) {
  tx.insert(notificationOutbox)
    .values({
      operation: OutboxOperation.Cancel,
      workflow: cancel.workflow,
      recipients: cancel.recipientIds ?? [],
      actorId: null,
      data: {},
      cancellationKey: cancel.cancellationKey,
      lane: cancel.lane ?? null,
      createdAt: now.toISOString(),
    })
    .run();
  nudgeDrainer();
}

export type EnqueueBulkArchive = {
  /** Limits the archive to one workflow. Leave it out for every workflow. */
  workflow?: WorkflowKey;
  /** Flat id filters on the messages' trigger data, e.g. `{ reply_id: "42" }`. */
  triggerData: Record<string, string>;
  lane?: OutboxLane;
};

/**
 * Writes a bulk archive of Unread messages in the caller's transaction and
 * nudges the drainer. Safe to send more than once: it only touches Unread
 * messages, so read ones stay in Inbox history.
 */
export function enqueueBulkArchive(
  tx: Queryable,
  now: Date,
  archive: EnqueueBulkArchive
) {
  if (Object.keys(archive.triggerData).length === 0) {
    throw new Error("An archive needs at least one trigger-data filter");
  }
  tx.insert(notificationOutbox)
    .values({
      operation: OutboxOperation.Archive,
      workflow: archive.workflow ?? null,
      recipients: [],
      actorId: null,
      data: archive.triggerData,
      lane: archive.lane ?? null,
      createdAt: now.toISOString(),
    })
    .run();
  nudgeDrainer();
}

/**
 * Writes a Course Activity send for one Instructor's course in the caller's
 * transaction, on the course's lane, and nudges the drainer. It carries no
 * counts: the drainer reads the running totals at send time, so bumps still
 * waiting merge into one send.
 */
export function enqueueCourseActivity(
  tx: Queryable,
  now: Date,
  input: { instructorId: number; courseId: number }
) {
  tx.insert(notificationOutbox)
    .values({
      operation: OutboxOperation.CourseActivity,
      workflow: "course-activity",
      recipients: [input.instructorId],
      actorId: null,
      data: { course_id: String(input.courseId) },
      lane: courseActivityLane(input.courseId),
      createdAt: now.toISOString(),
    })
    .run();
  nudgeDrainer();
}

function archiveTriggerData(data: Record<string, unknown>) {
  const filters: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== "string") {
      throw new Error(`Archive filter "${key}" is not a string`);
    }
    filters[key] = value;
  }
  return filters;
}

// ─── Sending one row ───

function identify(db: Queryable, userIds: number[]): Map<number, KnockUser> {
  if (userIds.length === 0) return new Map();
  const rows = db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(inArray(users.id, userIds))
    .all();
  return new Map(
    rows.map((user) => [
      user.id,
      { id: String(user.id), name: user.name, email: user.email },
    ])
  );
}

function rowWorkflow(row: OutboxRow): WorkflowKey {
  const workflow = row.workflow;
  if (workflow === null || !isWorkflowKey(workflow)) {
    throw new Error(`Unknown workflow "${workflow}" on a ${row.operation} row`);
  }
  return workflow;
}

async function send(
  db: Db,
  row: OutboxRow,
  now: Date,
  transport: KnockTransport
) {
  switch (row.operation) {
    case OutboxOperation.Trigger: {
      const workflow = rowWorkflow(row);
      const identified = identify(db, [
        ...row.recipients,
        ...(row.actorId === null ? [] : [row.actorId]),
      ]);
      const recipients = row.recipients.flatMap((userId) => {
        const user = identified.get(userId);
        return user ? [user] : [];
      });
      const actorUser =
        row.actorId === null ? undefined : identified.get(row.actorId);

      await transport.trigger({
        workflow,
        recipients,
        actor: actorUser ? { id: actorUser.id, name: actorUser.name } : null,
        data: { ...row.data, occurred_at: row.createdAt },
        cancellationKey: row.cancellationKey,
        idempotencyKey: `outbox-${row.id}`,
      });
      return;
    }
    case OutboxOperation.Cancel: {
      const workflow = rowWorkflow(row);
      if (row.cancellationKey === null) {
        throw new Error("A cancel row has no cancellation key");
      }
      try {
        await transport.cancel({
          workflow,
          cancellationKey: row.cancellationKey,
          recipients:
            row.recipients.length === 0 ? null : row.recipients.map(String),
        });
      } catch (error) {
        // The run is already gone: that is what the cancel wanted.
        if (error instanceof KnockApiError && error.status === 404) return;
        throw error;
      }
      return;
    }
    case OutboxOperation.Archive: {
      const workflow = row.workflow;
      if (workflow !== null && !isWorkflowKey(workflow)) {
        throw new Error(`Unknown workflow "${workflow}" on an archive row`);
      }
      await transport.bulkArchive({
        workflow,
        triggerData: archiveTriggerData(row.data),
      });
      return;
    }
    case OutboxOperation.CourseActivity:
      // Lists Unread, archives them, then triggers: up to three Knock calls.
      await sendCourseActivity(db, row, now, transport);
      return;
  }
}

type EarlierRow = { sentAt: string | null; failedAt: string | null };

/**
 * When a row that waits for the given earlier rows may go, if not yet: 10 s
 * after the latest of them was sent. While one of them is still waiting, look
 * again in 10 s. A failed one never reached Knock, so it holds nothing.
 */
function heldBehind(earlier: EarlierRow[], now: Date): Date | null {
  const reached = earlier.filter((row) => row.failedAt === null);
  if (reached.length === 0) return null;
  if (reached.some((row) => row.sentAt === null)) {
    return new Date(now.getTime() + KEY_HOLD_MS);
  }
  const latestSent = Math.max(
    ...reached.map((row) => Date.parse(row.sentAt ?? ""))
  );
  const until = new Date(latestSent + KEY_HOLD_MS);
  return until > now ? until : null;
}

const earlierRowFields = {
  sentAt: notificationOutbox.sentAt,
  failedAt: notificationOutbox.failedAt,
};

/**
 * When a cancel or a keyed trigger may go, if not yet: 10 s after the latest
 * earlier row of the other kind (trigger for a cancel, cancel for a trigger)
 * with its workflow and key was sent.
 */
function keyHeldUntil(db: Queryable, row: OutboxRow, now: Date) {
  const waitsFor =
    row.operation === OutboxOperation.Cancel
      ? OutboxOperation.Trigger
      : row.operation === OutboxOperation.Trigger
        ? OutboxOperation.Cancel
        : null;
  if (waitsFor === null) return null;
  if (row.workflow === null || row.cancellationKey === null) return null;
  const earlier = db
    .select(earlierRowFields)
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.operation, waitsFor),
        eq(notificationOutbox.workflow, row.workflow),
        eq(notificationOutbox.cancellationKey, row.cancellationKey),
        lt(notificationOutbox.id, row.id)
      )
    )
    .orderBy(desc(notificationOutbox.id))
    .limit(1)
    .get();
  return heldBehind(earlier ? [earlier] : [], now);
}

/**
 * When a bulk archive may go, if not yet: 10 s after every earlier trigger
 * whose messages it would archive (its workflow, if it names one, and its
 * trigger-data filter) was sent, since Knock creates messages asynchronously
 * and an archive that arrives first finds nothing to archive.
 */
function archiveHeldUntil(db: Queryable, row: OutboxRow, now: Date) {
  if (row.operation !== OutboxOperation.Archive) return null;
  const filters = Object.entries(archiveTriggerData(row.data)).map(
    ([key, value]) =>
      sql`json_extract(${notificationOutbox.data}, ${`$.${key}`}) = ${value}`
  );
  const earlier = db
    .select(earlierRowFields)
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.operation, OutboxOperation.Trigger),
        row.workflow === null
          ? undefined
          : eq(notificationOutbox.workflow, row.workflow),
        lt(notificationOutbox.id, row.id),
        ...filters
      )
    )
    .all();
  return heldBehind(earlier, now);
}

// ─── Failures ───

/** Network, timeout, 5xx and 429 are retried. Anything else fails the row. */
function isRetryable(error: unknown) {
  // Not a Knock response: a Cadence bug (an unknown workflow, an operation
  // not built yet). Retrying won't fix it, so fail the row for the admin page.
  if (!(error instanceof KnockApiError)) return false;
  const { status } = error;
  return (
    status === undefined || status === 408 || status === 429 || status >= 500
  );
}

/** 30 s, 1 m, 2 m … capped at 1 h, by how many attempts have failed. */
function backoffMs(failedAttempts: number) {
  return Math.min(
    BACKOFF_START_MS * 2 ** Math.max(0, failedAttempts - 1),
    BACKOFF_CAP_MS
  );
}

/** When the row's 7-day retry budget (and its stuck clock) started. */
function budgetStart(row: { createdAt: string; retriedAt: string | null }) {
  return new Date(row.retriedAt ?? row.createdAt);
}

/** Records a failed attempt. Returns when the drainer must pause, if it must. */
function recordFailure(
  db: Db,
  row: OutboxRow,
  now: Date,
  error: unknown
): Date | null {
  const attempts = row.attempts + 1;
  const message = error instanceof Error ? error.message : String(error);
  const status = error instanceof KnockApiError ? error.status : undefined;
  const code = error instanceof KnockApiError ? error.code : undefined;

  const pauseUntil =
    status === 429 && error instanceof KnockApiError
      ? new Date(now.getTime() + (error.retryAfterMs ?? RATE_LIMIT_PAUSE_MS))
      : null;
  const outOfBudget =
    now.getTime() - budgetStart(row).getTime() >= RETRY_BUDGET_MS;
  const fails = !isRetryable(error) || outOfBudget;

  let nextAttemptAt: Date | null = null;
  if (!fails) {
    const backoff = new Date(now.getTime() + backoffMs(attempts));
    nextAttemptAt = pauseUntil && pauseUntil > backoff ? pauseUntil : backoff;
  }

  console.error("[notifications] outbox attempt failed", {
    rowId: row.id,
    operation: row.operation,
    workflow: row.workflow,
    lane: row.lane,
    attempt: attempts,
    status: status ?? null,
    code: code ?? null,
    error: message,
    outcome: fails
      ? outOfBudget && isRetryable(error)
        ? "failed: gave up after 7 days"
        : "failed: permanent error"
      : "retrying",
    nextAttemptAt: nextAttemptAt?.toISOString() ?? null,
  });

  db.update(notificationOutbox)
    .set({
      attempts,
      lastError: status === undefined ? message : `${status} ${message}`,
      nextAttemptAt: nextAttemptAt?.toISOString() ?? null,
      failedAt: fails ? now.toISOString() : null,
    })
    .where(eq(notificationOutbox.id, row.id))
    .run();
  return pauseUntil;
}

// ─── Draining ───

const unsent = and(
  isNull(notificationOutbox.sentAt),
  isNull(notificationOutbox.failedAt)
);

/**
 * The rows that may go next: every unsent row with no lane, plus the oldest
 * unsent row of each lane.
 */
function candidates(db: Queryable) {
  const laneHeads = db
    .select({ id: min(notificationOutbox.id) })
    .from(notificationOutbox)
    .where(and(unsent, isNotNull(notificationOutbox.lane)))
    .groupBy(notificationOutbox.lane);
  return and(
    unsent,
    or(
      isNull(notificationOutbox.lane),
      inArray(notificationOutbox.id, laneHeads)
    )
  );
}

function nextDueRow(db: Queryable, now: Date): OutboxRow | undefined {
  return db
    .select()
    .from(notificationOutbox)
    .where(
      and(
        candidates(db),
        or(
          isNull(notificationOutbox.nextAttemptAt),
          lte(notificationOutbox.nextAttemptAt, now.toISOString())
        )
      )
    )
    .orderBy(asc(notificationOutbox.id))
    .limit(1)
    .get();
}

function earliestNextAttempt(db: Queryable, now: Date): Date | null {
  const next = db
    .select({ nextAttemptAt: notificationOutbox.nextAttemptAt })
    .from(notificationOutbox)
    .where(candidates(db))
    // SQLite sorts nulls (due now) first.
    .orderBy(asc(notificationOutbox.nextAttemptAt))
    .limit(1)
    .get();
  if (!next) return null;
  return next.nextAttemptAt === null ? now : new Date(next.nextAttemptAt);
}

// A 429 is about the Knock account behind a transport, so the pause is kept
// per transport, and every drain through it waits it out.
const rateLimitedUntil = new WeakMap<KnockTransport, Date>();

export type DrainResult = {
  /** Rows Knock accepted (a cancel whose run was gone counts). */
  sent: number;
  failedAttempts: number;
  /** When the next row may go, or null if none is waiting. */
  nextAttemptAt: Date | null;
};

/**
 * Sends the rows that are due at `now`, oldest first and lanes in order,
 * until none is due, a 429 pauses delivery, or `maxCalls` Knock calls have
 * been made.
 */
export async function drainOutbox(
  db: Db,
  now: Date,
  transport: KnockTransport,
  options: { maxCalls?: number } = {}
): Promise<DrainResult> {
  const maxCalls = options.maxCalls ?? Infinity;
  let sent = 0;
  let failedAttempts = 0;
  let pausedUntil = rateLimitedUntil.get(transport) ?? null;
  if (pausedUntil && pausedUntil <= now) pausedUntil = null;

  while (!pausedUntil && sent + failedAttempts < maxCalls) {
    const row = nextDueRow(db, now);
    if (!row) break;

    // A later Course Activity bump on the lane will send the totals.
    if (isSupersededCourseActivity(db, row)) {
      db.update(notificationOutbox)
        .set({ sentAt: now.toISOString(), nextAttemptAt: null })
        .where(eq(notificationOutbox.id, row.id))
        .run();
      continue;
    }

    const heldUntil =
      keyHeldUntil(db, row, now) ??
      archiveHeldUntil(db, row, now) ??
      courseActivityHeldUntil(db, row, now);
    if (heldUntil) {
      db.update(notificationOutbox)
        .set({ nextAttemptAt: heldUntil.toISOString() })
        .where(eq(notificationOutbox.id, row.id))
        .run();
      continue;
    }

    try {
      await send(db, row, now, transport);
      db.update(notificationOutbox)
        .set({
          sentAt: now.toISOString(),
          attempts: row.attempts + 1,
          nextAttemptAt: null,
          lastError: null,
        })
        .where(eq(notificationOutbox.id, row.id))
        .run();
      sent++;
    } catch (error) {
      failedAttempts++;
      const pause = recordFailure(db, row, now, error);
      if (pause) {
        rateLimitedUntil.set(transport, pause);
        pausedUntil = pause;
      }
    }
  }

  const next = earliestNextAttempt(db, now);
  return {
    sent,
    failedAttempts,
    nextAttemptAt:
      next && pausedUntil && pausedUntil > next ? pausedUntil : next,
  };
}

// ─── The drainer in the server process ───
// One per process, started at server start (app/entry.server.tsx). It drains
// once on start, when nudged, and on a timer while rows are waiting, one
// Knock call at a time with PACE_MS between calls. Kept on globalThis so a
// dev reload of this module doesn't start a second one. Tests never start
// it: they call drainOutbox themselves.

type Drainer = {
  db: Db;
  transport: KnockTransport;
  clock: () => Date;
  running: boolean;
  rerun: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  timerAt: number;
  lastCallAt: number;
};

declare global {
  var __cadenceNotificationsDrainer: Drainer | undefined;
}

/** Runs the drainer in `delayMs`, unless it is already due to run sooner. */
function schedule(drainer: Drainer, delayMs: number) {
  const at = drainer.clock().getTime() + delayMs;
  if (drainer.timer && drainer.timerAt <= at) return;
  if (drainer.timer) clearTimeout(drainer.timer);
  drainer.timerAt = at;
  drainer.timer = setTimeout(() => {
    drainer.timer = null;
    void run(drainer);
  }, delayMs);
  drainer.timer.unref();
}

async function run(drainer: Drainer) {
  if (drainer.running) {
    drainer.rerun = true;
    return;
  }
  const paceWait = drainer.lastCallAt + PACE_MS - drainer.clock().getTime();
  if (paceWait > 0) {
    schedule(drainer, paceWait);
    return;
  }

  drainer.running = true;
  let delayMs: number | null;
  try {
    const result = await drainOutbox(
      drainer.db,
      drainer.clock(),
      drainer.transport,
      { maxCalls: 1 }
    );
    if (result.sent + result.failedAttempts > 0) {
      drainer.lastCallAt = drainer.clock().getTime();
    }
    delayMs = result.nextAttemptAt
      ? result.nextAttemptAt.getTime() - drainer.clock().getTime()
      : null;
  } catch (error) {
    // A drain that threw leaves its rows waiting: try again later.
    console.error("[notifications] drain failed", error);
    delayMs = BACKOFF_START_MS;
  } finally {
    drainer.running = false;
  }

  if (drainer.rerun) {
    drainer.rerun = false;
    delayMs = 0;
  }
  if (delayMs !== null) {
    schedule(drainer, Math.min(Math.max(delayMs, PACE_MS), HOUR_MS));
  }
}

export function startDrainer(options: {
  db: Db;
  transport: KnockTransport;
  clock?: () => Date;
}) {
  if (globalThis.__cadenceNotificationsDrainer) return;
  const drainer: Drainer = {
    db: options.db,
    transport: options.transport,
    clock: options.clock ?? (() => new Date()),
    running: false,
    rerun: false,
    timer: null,
    timerAt: 0,
    lastCallAt: 0,
  };
  globalThis.__cadenceNotificationsDrainer = drainer;
  void run(drainer);
}

/**
 * Asks the drainer to run soon. Called inside the caller's transaction:
 * better-sqlite3 transactions are synchronous, so by the time setImmediate
 * fires the transaction has committed (or rolled back, leaving nothing to
 * send). The request does not wait for it.
 */
export function nudgeDrainer() {
  const drainer = globalThis.__cadenceNotificationsDrainer;
  if (!drainer) return;
  setImmediate(() => void run(drainer));
}
