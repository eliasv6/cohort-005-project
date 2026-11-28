import { and, asc, count, eq, gt, isNull, like, max, sql } from "drizzle-orm";
import { enrollments, notificationOutbox, OutboxOperation } from "~/db/schema";
import type { Db, Queryable } from "~/db/types";
import { armNudges, NOTHING_ARMED, rearmInactive } from "./nudges.server";
import { enrollmentLane } from "./outbox.server";

// ─── The Motivation backfill ───
// A one-off run at the Motivation phase's launch (spec #22, "Launch
// behaviour"), so the Enrollments that predate it are treated as if
// Motivation had always been running. Nothing is caught up and nobody is
// flooded: Completed and halfway are stamped silently, and only the nudges
// still to come are armed. It enqueues outbox rows and never calls Knock;
// the drainer paces delivery.
//
// The silent stamps are shared with the seed (scripts/seed.ts), whose
// Enrollments also predate launch.

/**
 * Stamps `completedAt` and `halfwayAt` silently from the Student's lesson
 * completions among the course's current lessons, at the latest completion's
 * time: Completed at 100%, halfway at or above 50% (and on every Completed
 * Enrollment). A course with no lessons is never Completed. Stamps already
 * set are kept.
 */
export function stampProgressSilently(tx: Queryable) {
  tx.run(sql`
    WITH progress AS (
      SELECT e.id AS enrollment_id,
        (SELECT count(*) FROM lessons l JOIN modules m ON m.id = l.module_id
          WHERE m.course_id = e.course_id) AS total,
        (SELECT count(DISTINCT lp.lesson_id) FROM lesson_progress lp
          JOIN lessons l ON l.id = lp.lesson_id
          JOIN modules m ON m.id = l.module_id
          WHERE m.course_id = e.course_id AND lp.user_id = e.user_id
            AND lp.status = 'completed') AS done,
        (SELECT max(lp.completed_at) FROM lesson_progress lp
          JOIN lessons l ON l.id = lp.lesson_id
          JOIN modules m ON m.id = l.module_id
          WHERE m.course_id = e.course_id AND lp.user_id = e.user_id
            AND lp.status = 'completed') AS latest
      FROM enrollments e
    )
    UPDATE enrollments SET
      halfway_at = coalesce(halfway_at, completed_at, (SELECT latest FROM progress
        WHERE enrollment_id = enrollments.id AND total > 0 AND done * 2 >= total)),
      completed_at = coalesce(completed_at, (SELECT latest FROM progress
        WHERE enrollment_id = enrollments.id AND total > 0 AND done = total))
  `);
}

/**
 * Sets `lastActiveAt` to the Student's latest activity on the course: a
 * Watched second or a lesson completion (opening a lesson doesn't count). A
 * later `lastActiveAt` already recorded is kept.
 */
export function stampLastActive(tx: Queryable) {
  tx.run(sql`
    UPDATE enrollments SET last_active_at = (
      SELECT max(at) FROM (
        SELECT enrollments.last_active_at AS at
        UNION ALL
        SELECT w.created_at FROM video_watch_events w
          JOIN lessons l ON l.id = w.lesson_id
          JOIN modules m ON m.id = l.module_id
          WHERE m.course_id = enrollments.course_id
            AND w.user_id = enrollments.user_id AND w.position_seconds > 0
        UNION ALL
        SELECT lp.completed_at FROM lesson_progress lp
          JOIN lessons l ON l.id = lp.lesson_id
          JOIN modules m ON m.id = l.module_id
          WHERE m.course_id = enrollments.course_id
            AND lp.user_id = enrollments.user_id AND lp.status = 'completed'
      )
    )
  `);
}

/**
 * What a backfill run did: the Enrollments it newly stamped, and the nudge
 * triggers it enqueued.
 */
export type BackfillResult = {
  completed: number;
  halfway: number;
  active: number;
  notStarted: number;
  inactive: number;
};

function countStamped(tx: Queryable) {
  return (
    tx
      .select({
        completed: count(enrollments.completedAt),
        halfway: count(enrollments.halfwayAt),
        active: count(enrollments.lastActiveAt),
      })
      .from(enrollments)
      .get() ?? { completed: 0, halfway: 0, active: 0 }
  );
}

/** The Enrollments whose lane has outbox rows: the module has armed them. */
function enrollmentLanesInUse(tx: Queryable): Set<string> {
  return new Set(
    tx
      .selectDistinct({ lane: notificationOutbox.lane })
      .from(notificationOutbox)
      .where(like(notificationOutbox.lane, "enrollment:%"))
      .all()
      .map((row) => row.lane ?? "")
  );
}

/**
 * Runs the Motivation backfill in one transaction, in order: stamps Completed
 * and halfway silently, sets `lastActiveAt`, then arms each open Enrollment's
 * nudges through the arming function, from nothing armed. Inactive is armed
 * from `lastActiveAt` as generation 1, so its due times that have passed
 * count as used; Not started is armed only if its +3 d is still to come; an
 * Open Refund Request arms nothing.
 *
 * An Enrollment with rows on its lane was armed by the module already (it
 * was created after launch, or by an earlier run), so it is left alone. That
 * makes a second run harmless.
 */
export function backfillMotivation(db: Db, now: Date): BackfillResult {
  return db.transaction((tx) => {
    const before = countStamped(tx);
    stampProgressSilently(tx);
    stampLastActive(tx);
    const stamped = countStamped(tx);

    const armedAlready = enrollmentLanesInUse(tx);
    const lastRowId =
      tx
        .select({ id: max(notificationOutbox.id) })
        .from(notificationOutbox)
        .get()?.id ?? 0;

    const open = tx
      .select()
      .from(enrollments)
      .where(isNull(enrollments.completedAt))
      .orderBy(asc(enrollments.id))
      .all()
      .filter((row) => !armedAlready.has(enrollmentLane(row.id)));
    for (const enrollment of open) {
      if (enrollment.inactiveArmedAt === null) {
        const rearm = rearmInactive(enrollment);
        if (rearm) {
          tx.update(enrollments)
            .set(rearm)
            .where(eq(enrollments.id, enrollment.id))
            .run();
        }
      }
      armNudges(tx, now, enrollment.id, NOTHING_ARMED);
    }

    const triggers = tx
      .select({ workflow: notificationOutbox.workflow })
      .from(notificationOutbox)
      .where(
        and(
          gt(notificationOutbox.id, lastRowId),
          eq(notificationOutbox.operation, OutboxOperation.Trigger)
        )
      )
      .all();
    return {
      completed: stamped.completed - before.completed,
      halfway: stamped.halfway - before.halfway,
      active: stamped.active - before.active,
      notStarted: triggers.filter((row) => row.workflow === "not-started")
        .length,
      inactive: triggers.filter((row) => row.workflow === "inactive").length,
    };
  });
}
