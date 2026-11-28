import { and, asc, eq } from "drizzle-orm";
import { courses, enrollments, lessons, modules } from "~/db/schema";
import type { Queryable } from "~/db/types";
import { bumpCourseActivity } from "./course-activity.server";
import { enqueueCancel, enqueueTrigger, enrollmentLane } from "./outbox.server";

// ─── Time-based nudges ───
// Not started (type 5) today; Inactive (type 6) joins it. Nothing is mirrored
// onto Knock recipients: what is armed in Knock is always worked out from
// Cadence's data, and every nudge carries absolute due timestamps. So every
// path that arms or suppresses a nudge (a new Enrollment, activity, Completed,
// a Refund Request raised or declined, a per-course mute or unmute, the
// launch backfill) goes through one arming function, `armNudges`.
//
// How it works: `planNudges` is a pure function from an Enrollment's facts
// and the clock to the nudges that should be live in Knock right now. Because
// every change of those facts goes through `armNudges`, the plan of the facts
// as they stand is also what Knock has armed. A caller reads the plan before
// its write (`armedNudges`), makes the write, then calls `armNudges` with it:
// it cancels what is no longer planned and triggers what newly is, on the
// Enrollment's lane, so a cancel can never overtake its trigger.
//
// A due time at or before `now` is used up: it has fired already, or it fell
// due while the nudge was held back, so it is never sent again. A used-up due
// time never goes to Knock as a past time: a nudge with no live due time is
// not triggered, and a step of a multi-step nudge (Inactive) that is used up
// goes as null, which the Knock workflow skips.

const DAY_MS = 24 * 60 * 60 * 1000;
/** Not started is due this long after the Enrollment was created. */
const NOT_STARTED_AFTER_MS = 3 * DAY_MS;

type Enrollment = typeof enrollments.$inferSelect;

/** What the plan is worked out from. Later nudge rules add facts here. */
export type NudgeFacts = Pick<
  Enrollment,
  "enrolledAt" | "lastActiveAt" | "completedAt"
>;

/** The nudges that should be live in Knock, with their absolute due times. */
export type NudgePlan = {
  notStarted: { dueAt: string } | null;
};

/** Nothing armed: a new Enrollment, or one the backfill hasn't armed yet. */
export const NOTHING_ARMED: NudgePlan = { notStarted: null };

/** Whether `dueAt` is still to come. A due time at or before `now` is used up. */
function live(dueAt: Date, now: Date): string | null {
  return dueAt.getTime() > now.getTime() ? dueAt.toISOString() : null;
}

/** What should be armed for an Enrollment with these facts, as of `now`. */
export function planNudges(facts: NudgeFacts, now: Date): NudgePlan {
  const finished = facts.completedAt !== null;
  const started = facts.lastActiveAt !== null;

  const notStartedDue =
    finished || started
      ? null
      : live(
          new Date(Date.parse(facts.enrolledAt) + NOT_STARTED_AFTER_MS),
          now
        );

  return {
    notStarted: notStartedDue === null ? null : { dueAt: notStartedDue },
  };
}

function getEnrollment(tx: Queryable, enrollmentId: number) {
  const enrollment = tx
    .select()
    .from(enrollments)
    .where(eq(enrollments.id, enrollmentId))
    .get();
  if (!enrollment) throw new Error("Enrollment not found");
  return enrollment;
}

/** What Knock has armed for the Enrollment now. Read it before a write. */
export function armedNudges(
  tx: Queryable,
  now: Date,
  enrollmentId: number
): NudgePlan {
  return planNudges(getEnrollment(tx, enrollmentId), now);
}

function notStartedKey(enrollmentId: number) {
  return `not-started:${enrollmentId}`;
}

function firstLesson(tx: Queryable, courseId: number) {
  return tx
    .select({ id: lessons.id, title: lessons.title })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .orderBy(asc(modules.position), asc(lessons.position), asc(lessons.id))
    .limit(1)
    .get();
}

/**
 * The arming function. Brings what Knock has armed for the Enrollment from
 * `armed` (what was armed before the caller's write: `armedNudges`, or
 * `NOTHING_ARMED`) to what its facts plan now. Cancels go before triggers,
 * all on the Enrollment's lane.
 */
export function armNudges(
  tx: Queryable,
  now: Date,
  enrollmentId: number,
  armed: NudgePlan
) {
  const enrollment = getEnrollment(tx, enrollmentId);
  const plan = planNudges(enrollment, now);
  const lane = enrollmentLane(enrollment.id);

  if (armed.notStarted && armed.notStarted.dueAt !== plan.notStarted?.dueAt) {
    enqueueCancel(tx, now, {
      workflow: "not-started",
      cancellationKey: notStartedKey(enrollment.id),
      recipientIds: [enrollment.userId],
      lane,
    });
  }

  if (plan.notStarted && plan.notStarted.dueAt !== armed.notStarted?.dueAt) {
    triggerNotStarted(tx, now, enrollment, plan.notStarted.dueAt);
  }
}

function triggerNotStarted(
  tx: Queryable,
  now: Date,
  enrollment: Enrollment,
  dueAt: string
) {
  const course = tx
    .select({ id: courses.id, title: courses.title, slug: courses.slug })
    .from(courses)
    .where(eq(courses.id, enrollment.courseId))
    .get();
  if (!course) throw new Error("Course not found");
  // A course with no lessons has nothing to start with, so nothing is sent.
  // A later re-arm (a declined Refund Request, an unmute) may find a lesson,
  // and a cancel for the nudge that never went is harmless.
  const lesson = firstLesson(tx, course.id);
  if (!lesson) return;

  enqueueTrigger(tx, now, {
    workflow: "not-started",
    recipientIds: [enrollment.userId],
    actorId: null,
    data: {
      url: `/courses/${course.slug}/lessons/${lesson.id}`,
      course_id: String(course.id),
      course_title: course.title,
      enrollment_id: String(enrollment.id),
      lesson_title: lesson.title,
      due_at: dueAt,
    },
    cancellationKey: notStartedKey(enrollment.id),
    lane: enrollmentLane(enrollment.id),
  });
}

// ─── Event functions ───

/**
 * Enrollment created (Individual Purchase or Seat claimed): arms Not started
 * and bumps the Instructor's Course Activity summary (type 12).
 */
export function enrollmentCreated(
  tx: Queryable,
  now: Date,
  input: { enrollmentId: number }
) {
  const enrollment = tx
    .select({ userId: enrollments.userId, courseId: enrollments.courseId })
    .from(enrollments)
    .where(eq(enrollments.id, input.enrollmentId))
    .get();
  if (!enrollment) throw new Error("Enrollment not found");

  armNudges(tx, now, input.enrollmentId, NOTHING_ARMED);
  bumpCourseActivity(tx, now, {
    courseId: enrollment.courseId,
    actorId: enrollment.userId,
    newEnrollments: 1,
  });
}

/**
 * Activity recorded (a Watched second or a lesson completion) on a lesson:
 * stamps `lastActiveAt` on the Student's Enrollment on the lesson's course,
 * and re-arms. The first activity cancels Not started. Someone with no
 * Enrollment on the course is ignored.
 */
export function activityRecorded(
  tx: Queryable,
  now: Date,
  input: { userId: number; lessonId: number }
) {
  const lesson = tx
    .select({ courseId: modules.courseId })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(lessons.id, input.lessonId))
    .get();
  if (!lesson) throw new Error("Lesson not found");

  const enrollmentIds = tx
    .select({ id: enrollments.id })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.userId, input.userId),
        eq(enrollments.courseId, lesson.courseId)
      )
    )
    .all();

  for (const { id } of enrollmentIds) {
    const armed = armedNudges(tx, now, id);
    tx.update(enrollments)
      .set({ lastActiveAt: now.toISOString() })
      .where(eq(enrollments.id, id))
      .run();
    armNudges(tx, now, id, armed);
  }
}
