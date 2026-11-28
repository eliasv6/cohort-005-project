import {
  and,
  avg,
  count,
  desc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
  ne,
} from "drizzle-orm";
import {
  courseActivity,
  courseRatings,
  courses,
  notificationOutbox,
  OutboxOperation,
  users,
} from "~/db/schema";
import type { Db, Queryable } from "~/db/types";
import type { TriggerData } from "./catalogue";
import type { KnockTransport } from "./transport.server";

// ─── Sending a Course Activity summary (type 12) ───
// The drainer's half of "Course Activity: archive and replace" (spec #22).
// A `course-activity` outbox row carries no counts, only the Instructor (its
// one recipient) and `{ course_id }`. At send time the drainer:
// 1. lists the Instructor's Unread course-activity messages for the course;
// 2. found some: archives those exact ids and records them on the row
//    (`archivedMessageId`), so a retry skips straight to step 3 and never
//    resets the totals; found none: the summary was read (clicked, or Mark
//    all read), so it starts a fresh one with only the bumps since;
// 3. triggers a new summary with the running totals, and ratings derived
//    from the course ratings updated since `since`.
//
// Bumps that are still waiting merge: a row with a later unsent row behind it
// on its lane is skipped, and the later one sends the totals. And a summary
// waits 10 s after the previous one was sent, because Knock creates messages
// asynchronously: listing too soon could miss the previous summary and leave
// two Unread.

type OutboxRow = typeof notificationOutbox.$inferSelect;

const SUMMARY_HOLD_MS = 10 * 1000;

function rowTarget(row: OutboxRow) {
  const [instructorId] = row.recipients;
  const courseId = Number(row.data.course_id);
  if (instructorId === undefined || !Number.isInteger(courseId)) {
    throw new Error("A course-activity row needs an Instructor and a course");
  }
  return { instructorId, courseId };
}

function getActivity(db: Queryable, instructorId: number, courseId: number) {
  return db
    .select()
    .from(courseActivity)
    .where(
      and(
        eq(courseActivity.instructorId, instructorId),
        eq(courseActivity.courseId, courseId)
      )
    )
    .get();
}

/**
 * Whether a later bump for the same Instructor is still waiting on the lane,
 * so this row can be skipped and that one sends the totals. Not once this
 * row has archived the previous summary: skipping it then would make the
 * later row find nothing Unread and reset the totals.
 */
export function isSupersededCourseActivity(db: Queryable, row: OutboxRow) {
  if (row.operation !== OutboxOperation.CourseActivity) return false;
  if (row.archivedMessageId !== null || row.lane === null) return false;
  const later = db
    .select({ recipients: notificationOutbox.recipients })
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.operation, OutboxOperation.CourseActivity),
        eq(notificationOutbox.lane, row.lane),
        gt(notificationOutbox.id, row.id),
        isNull(notificationOutbox.sentAt),
        isNull(notificationOutbox.failedAt)
      )
    )
    .all();
  const [instructorId] = row.recipients;
  return later.some((other) => other.recipients[0] === instructorId);
}

/**
 * When a summary may go, if not yet: 10 s after the previous summary on its
 * lane was sent. A skipped (merged) row made no Knock call, so it has no
 * attempts and doesn't count.
 */
export function courseActivityHeldUntil(
  db: Queryable,
  row: OutboxRow,
  now: Date
): Date | null {
  if (row.operation !== OutboxOperation.CourseActivity || row.lane === null) {
    return null;
  }
  const previous = db
    .select({ sentAt: notificationOutbox.sentAt })
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.operation, OutboxOperation.CourseActivity),
        eq(notificationOutbox.lane, row.lane),
        lt(notificationOutbox.id, row.id),
        isNotNull(notificationOutbox.sentAt),
        gt(notificationOutbox.attempts, 0)
      )
    )
    .orderBy(desc(notificationOutbox.id))
    .limit(1)
    .get();
  if (!previous?.sentAt) return null;
  const until = new Date(Date.parse(previous.sentAt) + SUMMARY_HOLD_MS);
  return until > now ? until : null;
}

/**
 * The Instructor read the last summary: start a fresh one at the first bump
 * since it was sent, keeping only the counts it didn't show. Running it twice
 * (a retry after the trigger failed) changes nothing more.
 */
function startFreshSummary(
  db: Queryable,
  activity: typeof courseActivity.$inferSelect,
  now: Date
) {
  db.update(courseActivity)
    .set({
      since: activity.pendingSince ?? now.toISOString(),
      newEnrollments: Math.max(
        0,
        activity.newEnrollments - activity.sentNewEnrollments
      ),
      completions: Math.max(0, activity.completions - activity.sentCompletions),
      sentNewEnrollments: 0,
      sentCompletions: 0,
    })
    .where(eq(courseActivity.id, activity.id))
    .run();
}

/** One rating per Student at its current value, updated since `since`. */
function ratingsSince(
  db: Queryable,
  courseId: number,
  instructorId: number,
  since: string
) {
  const result = db
    .select({ count: count(), average: avg(courseRatings.rating) })
    .from(courseRatings)
    .where(
      and(
        eq(courseRatings.courseId, courseId),
        ne(courseRatings.userId, instructorId),
        gte(courseRatings.updatedAt, since)
      )
    )
    .get();
  const ratingsCount = result?.count ?? 0;
  return {
    ratings_count: ratingsCount,
    ratings_average:
      ratingsCount === 0 || result?.average == null
        ? null
        : Number(result.average),
  };
}

export async function sendCourseActivity(
  db: Db,
  row: OutboxRow,
  now: Date,
  transport: KnockTransport
) {
  const { instructorId, courseId } = rowTarget(row);
  const recipientId = String(instructorId);

  if (row.archivedMessageId === null) {
    const unread = await transport.listUnreadMessages({
      recipientId,
      workflow: "course-activity",
      triggerData: { course_id: String(courseId) },
    });
    if (unread.length > 0) {
      await transport.archiveMessages({ messageIds: unread });
      db.update(notificationOutbox)
        .set({ archivedMessageId: unread.join(",") })
        .where(eq(notificationOutbox.id, row.id))
        .run();
    } else {
      const activity = getActivity(db, instructorId, courseId);
      if (activity) startFreshSummary(db, activity, now);
    }
  }

  const activity = getActivity(db, instructorId, courseId);
  const target = db
    .select({
      title: courses.title,
      name: users.name,
      email: users.email,
    })
    .from(courses)
    .innerJoin(users, eq(users.id, instructorId))
    .where(eq(courses.id, courseId))
    .get();
  if (!activity || !target) {
    throw new Error("A course-activity row's summary or course is gone");
  }

  const data: TriggerData<"course-activity"> = {
    occurred_at: row.createdAt,
    url: `/instructor/${courseId}/students`,
    course_id: String(courseId),
    course_title: target.title,
    since: activity.since,
    new_enrollments: activity.newEnrollments,
    completions: activity.completions,
    ...ratingsSince(db, courseId, instructorId, activity.since),
  };

  // Bumps made while the trigger is in flight set `pendingSince` afresh. On
  // failure the snapshot's own pending time comes back.
  db.update(courseActivity)
    .set({ pendingSince: null })
    .where(eq(courseActivity.id, activity.id))
    .run();
  try {
    await transport.trigger({
      workflow: "course-activity",
      recipients: [{ id: recipientId, name: target.name, email: target.email }],
      actor: null,
      data,
      cancellationKey: null,
      idempotencyKey: `outbox-${row.id}`,
    });
  } catch (error) {
    const current = getActivity(db, instructorId, courseId);
    if (current && activity.pendingSince !== null) {
      db.update(courseActivity)
        .set({ pendingSince: activity.pendingSince })
        .where(eq(courseActivity.id, current.id))
        .run();
    }
    throw error;
  }

  db.update(courseActivity)
    .set({
      sentNewEnrollments: data.new_enrollments,
      sentCompletions: data.completions,
    })
    .where(eq(courseActivity.id, activity.id))
    .run();
}
