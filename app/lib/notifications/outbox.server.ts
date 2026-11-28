import { and, asc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { notificationOutbox, OutboxOperation, users } from "~/db/schema";
import type { Db, Queryable } from "~/db/types";
import { isWorkflowKey, type TriggerData, type WorkflowKey } from "./catalogue";
import type { KnockTransport, KnockUser } from "./transport.server";

// ─── The outbox and its drainer ───
// Event functions write one row per Knock call inside the caller's
// transaction, so the row commits or rolls back with the event. The drainer
// sends rows after commit. The request never waits for Knock, and a Knock
// failure leaves the row waiting for the next attempt.
//
// Basic for now: every failed attempt retries 30 s later, with no lanes, no
// pacing and no giving up (#31 adds those).

type OutboxRow = typeof notificationOutbox.$inferSelect;

const RETRY_DELAY_MS = 30_000;

export type EnqueueTrigger<K extends WorkflowKey> = {
  workflow: K;
  recipientIds: number[];
  actorId: number | null;
  /** Everything but `occurred_at`, which is the row's creation time. */
  data: Omit<TriggerData<K>, "occurred_at">;
  cancellationKey?: string;
  lane?: string;
};

/** Writes a trigger row in the caller's transaction and nudges the drainer. */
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

export type EnqueueBulkArchive = {
  /** Limits the archive to one workflow. Leave it out for every workflow. */
  workflow?: WorkflowKey;
  /** Flat id filters on the messages' trigger data, e.g. `{ reply_id: "42" }`. */
  triggerData: Record<string, string>;
  lane?: string;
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

async function send(db: Db, row: OutboxRow, transport: KnockTransport) {
  switch (row.operation) {
    case OutboxOperation.Trigger: {
      const workflow = row.workflow;
      if (workflow === null || !isWorkflowKey(workflow)) {
        throw new Error(`Unknown workflow "${workflow}" on a trigger row`);
      }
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
    case OutboxOperation.Cancel:
    case OutboxOperation.CourseActivity:
      throw new Error(`Outbox operation "${row.operation}" is not built yet`);
  }
}

export type DrainResult = {
  sent: number;
  failedAttempts: number;
  /** When the earliest row still waiting is due, or null if none is waiting. */
  nextAttemptAt: Date | null;
};

/** Sends every row that is due at `now`, oldest first. */
export async function drainOutbox(
  db: Db,
  now: Date,
  transport: KnockTransport
): Promise<DrainResult> {
  const unsent = and(
    isNull(notificationOutbox.sentAt),
    isNull(notificationOutbox.failedAt)
  );
  const due = db
    .select()
    .from(notificationOutbox)
    .where(
      and(
        unsent,
        or(
          isNull(notificationOutbox.nextAttemptAt),
          lte(notificationOutbox.nextAttemptAt, now.toISOString())
        )
      )
    )
    .orderBy(asc(notificationOutbox.id))
    .all();

  let sent = 0;
  let failedAttempts = 0;
  for (const row of due) {
    try {
      await send(db, row, transport);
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
      const message = error instanceof Error ? error.message : String(error);
      console.error("[notifications] outbox attempt failed", {
        rowId: row.id,
        operation: row.operation,
        workflow: row.workflow,
        attempt: row.attempts + 1,
        error: message,
      });
      db.update(notificationOutbox)
        .set({
          attempts: row.attempts + 1,
          nextAttemptAt: new Date(now.getTime() + RETRY_DELAY_MS).toISOString(),
          lastError: message,
        })
        .where(eq(notificationOutbox.id, row.id))
        .run();
      failedAttempts++;
    }
  }

  const next = db
    .select({ nextAttemptAt: notificationOutbox.nextAttemptAt })
    .from(notificationOutbox)
    .where(unsent)
    .orderBy(asc(notificationOutbox.nextAttemptAt))
    .limit(1)
    .get();

  return {
    sent,
    failedAttempts,
    nextAttemptAt: next
      ? next.nextAttemptAt === null
        ? now
        : new Date(next.nextAttemptAt)
      : null,
  };
}

// ─── The drainer in the server process ───
// One per process, started at server start (app/entry.server.tsx). It drains
// once on start, when nudged, and on a timer while rows are waiting. Kept on
// globalThis so a dev reload of this module doesn't start a second one.
// Tests never start it: they call drainOutbox themselves.

type Drainer = {
  db: Db;
  transport: KnockTransport;
  clock: () => Date;
  running: boolean;
  rerun: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

declare global {
  var __cadenceNotificationsDrainer: Drainer | undefined;
}

async function run(drainer: Drainer) {
  if (drainer.running) {
    drainer.rerun = true;
    return;
  }
  drainer.running = true;
  let result: DrainResult | null = null;
  try {
    result = await drainOutbox(drainer.db, drainer.clock(), drainer.transport);
  } catch (error) {
    console.error("[notifications] drain failed", error);
  } finally {
    drainer.running = false;
  }

  if (drainer.rerun) {
    drainer.rerun = false;
    void run(drainer);
    return;
  }

  if (drainer.timer) clearTimeout(drainer.timer);
  drainer.timer = null;
  // A drain that threw leaves its rows waiting: try again after the delay.
  const nextAttemptAt = result
    ? result.nextAttemptAt
    : new Date(drainer.clock().getTime() + RETRY_DELAY_MS);
  if (nextAttemptAt) {
    const delay = Math.max(
      0,
      nextAttemptAt.getTime() - drainer.clock().getTime()
    );
    drainer.timer = setTimeout(() => void run(drainer), delay);
    drainer.timer.unref();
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
