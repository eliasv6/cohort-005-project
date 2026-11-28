import {
  and,
  asc,
  count,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { notificationOutbox, OutboxOperation } from "~/db/schema";
import type { Db, Queryable } from "~/db/types";
import { nudgeDrainer } from "./outbox.server";

// ─── The Platform Admin outbox page ───
// Route-facing functions for /admin/notifications. The route checks that the
// session user is a Platform Admin; these trust their caller.
//
// A row needs attention when it is stuck (unsent 15 minutes or more after it
// was created, or after its last Retry) or failed. A discarded row is failed
// too, so its lane carries on, but it has been dealt with and leaves the page.

const STUCK_AFTER_MS = 15 * 60 * 1000;

export type OutboxProblem = {
  id: number;
  status: "stuck" | "failed";
  operation: OutboxOperation;
  workflow: string | null;
  lane: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  /** How long ago the row was created. */
  ageMs: number;
  nextAttemptAt: Date | null;
  failedAt: Date | null;
};

function needsAttention(now: Date) {
  const stuckSince = new Date(now.getTime() - STUCK_AFTER_MS).toISOString();
  const stuck = and(
    isNull(notificationOutbox.sentAt),
    isNull(notificationOutbox.failedAt),
    lte(
      sql`coalesce(${notificationOutbox.retriedAt}, ${notificationOutbox.createdAt})`,
      stuckSince
    )
  );
  const failed = and(
    isNotNull(notificationOutbox.failedAt),
    isNull(notificationOutbox.discardedAt)
  );
  return or(stuck, failed);
}

/** Stuck and failed rows, oldest first. */
export function listOutboxProblems(db: Queryable, now: Date): OutboxProblem[] {
  return db
    .select()
    .from(notificationOutbox)
    .where(needsAttention(now))
    .orderBy(asc(notificationOutbox.id))
    .all()
    .map((row) => ({
      id: row.id,
      status: row.failedAt === null ? "stuck" : "failed",
      operation: row.operation,
      workflow: row.workflow,
      lane: row.lane,
      attempts: row.attempts,
      lastError: row.lastError,
      createdAt: new Date(row.createdAt),
      ageMs: now.getTime() - Date.parse(row.createdAt),
      nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt) : null,
      failedAt: row.failedAt ? new Date(row.failedAt) : null,
    }));
}

/** How many rows are stuck or failed, for the admin nav. */
export function countOutboxProblems(db: Queryable, now: Date): number {
  const row = db
    .select({ count: count() })
    .from(notificationOutbox)
    .where(needsAttention(now))
    .get();
  return row?.count ?? 0;
}

function getUnsentRow(db: Queryable, rowId: number) {
  const row = db
    .select()
    .from(notificationOutbox)
    .where(eq(notificationOutbox.id, rowId))
    .get();
  if (!row) throw new Error("That outbox row no longer exists.");
  if (row.sentAt !== null) throw new Error("That row has already been sent.");
  if (row.discardedAt !== null) {
    throw new Error("That row has already been discarded.");
  }
  return row;
}

/** Whether a row after this one on its lane has already reached Knock. */
function laterLaneRowSent(
  db: Queryable,
  row: { id: number; lane: string | null }
) {
  if (row.lane === null) return false;
  const later = db
    .select({ id: notificationOutbox.id })
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.lane, row.lane),
        gt(notificationOutbox.id, row.id),
        isNotNull(notificationOutbox.sentAt)
      )
    )
    .limit(1)
    .get();
  return later !== undefined;
}

/**
 * Retry: sends the row again from now, with a fresh 7-day budget and the
 * backoff starting over at 30 s.
 *
 * Refused once a later row on the row's lane has been sent: sending this one
 * now would put the lane out of order (a stale nudge trigger after its own
 * cancel, say). Such a row can only be discarded.
 */
export function retryOutboxRow(db: Db, now: Date, input: { rowId: number }) {
  db.transaction((tx) => {
    const row = getUnsentRow(tx, input.rowId);
    if (laterLaneRowSent(tx, row)) {
      throw new Error(
        "A later row on its lane has already been sent, so retrying this one would send it out of order. Discard it instead."
      );
    }
    tx.update(notificationOutbox)
      .set({
        failedAt: null,
        nextAttemptAt: null,
        attempts: 0,
        retriedAt: now.toISOString(),
      })
      .where(eq(notificationOutbox.id, input.rowId))
      .run();
  });
  nudgeDrainer();
}

/** Discard: marks the row failed, so its lane carries on without it. */
export function discardOutboxRow(db: Db, now: Date, input: { rowId: number }) {
  db.transaction((tx) => {
    const row = getUnsentRow(tx, input.rowId);
    tx.update(notificationOutbox)
      .set({
        failedAt: row.failedAt ?? now.toISOString(),
        discardedAt: now.toISOString(),
        nextAttemptAt: null,
      })
      .where(eq(notificationOutbox.id, input.rowId))
      .run();
  });
  nudgeDrainer();
}
