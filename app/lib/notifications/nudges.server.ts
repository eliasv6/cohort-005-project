import { and, asc, eq, ne, notExists } from "drizzle-orm";
import {
  coupons,
  courses,
  enrollments,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
  purchases,
  refunds,
  RefundStatus,
} from "~/db/schema";
import type { Queryable } from "~/db/types";
import { bumpCourseActivity } from "./course-activity.server";
import { enqueueCancel, enqueueTrigger, enrollmentLane } from "./outbox.server";

// ─── Time-based nudges ───
// Not started (type 5) and Inactive (type 6). Nothing is mirrored onto Knock
// recipients: what is armed in Knock is always worked out from Cadence's
// data, and every nudge carries absolute due timestamps. So every path that
// arms or suppresses a nudge (a new Enrollment, activity, Completed, a Refund
// Request raised or declined, a per-course mute or unmute, the launch
// backfill) goes through one arming function, `armNudges`.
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
//
// Inactive: a generation is armed from an activity time (`inactiveArmedAt`),
// with steps due at +7 d and +21 d. Cadence holds the "at most twice" budget:
// `inactiveNudgesUsed` counts the steps used before that activity, and only
// the steps the budget still covers are planned, in order. A re-arm
// (`rearmInactive`) starts generation n+1 from `lastActiveAt`, so
// `armNudges` cancels key `inactive:<id>:<n>` and triggers `…:<n+1>`.
//
// Refund hold: while the Student has an Open Refund Request on an Individual
// Purchase of the course (`refundHeld`), nothing is planned, so raising one
// cancels both nudges. Activity during the hold still stamps `lastActiveAt`
// but arms nothing. A decision lifts the hold: Inactive re-arms as a new
// generation from `lastActiveAt`, and Not started is triggered again if its
// due time is still to come. That trigger reuses the key `not-started:<id>`
// the raise cancelled, so the drainer holds it until 10 s after that cancel
// was sent. An approval deletes the Enrollment first, so there is nothing
// left to re-arm.
//
// Motivation mute: a Student can mute Your progress for one course
// (`motivationMuted` on the Enrollment). It suppresses like the Refund hold:
// nothing is planned while it is set, activity still stamps `lastActiveAt`,
// and unmuting re-arms Inactive as a new generation from `lastActiveAt`, with
// the due times that passed while muted used up. Halfway and Course completed
// aren't sent for a muted course either (progress.server.ts).

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Not started is due this long after the Enrollment was created. */
const NOT_STARTED_AFTER_MS = 3 * DAY_MS;
/** Inactive's steps are due this long after the activity they're armed from. */
const INACTIVE_AFTER_MS = [7 * DAY_MS, 21 * DAY_MS] as const;
/** Inactive is sent at most this many times per Enrollment. */
const INACTIVE_BUDGET = 2;
/** Activity re-arms Inactive at most this often per Enrollment. */
const INACTIVE_REARM_EVERY_MS = HOUR_MS;

type Enrollment = typeof enrollments.$inferSelect;

type InactiveFacts = Pick<
  Enrollment,
  "inactiveArmedAt" | "inactiveNudgesUsed" | "inactiveGeneration"
>;

/** What the plan is worked out from. Later nudge rules add facts here. */
export type NudgeFacts = Pick<
  Enrollment,
  "enrolledAt" | "lastActiveAt" | "completedAt" | "motivationMuted"
> &
  InactiveFacts & {
    /** An Open Refund Request on an Individual Purchase of the course. */
    refundHeld: boolean;
  };

/** Inactive's live generation. A null step is used up or out of budget. */
export type InactivePlan = {
  generation: number;
  firstDueAt: string | null;
  secondDueAt: string | null;
};

/** The nudges that should be live in Knock, with their absolute due times. */
export type NudgePlan = {
  notStarted: { dueAt: string } | null;
  inactive: InactivePlan | null;
};

/** Nothing armed: a new Enrollment, or one the backfill hasn't armed yet. */
export const NOTHING_ARMED: NudgePlan = { notStarted: null, inactive: null };

/** Whether `dueAt` is still to come. A due time at or before `now` is used up. */
function live(dueAt: Date, now: Date): string | null {
  return dueAt.getTime() > now.getTime() ? dueAt.toISOString() : null;
}

/** What should be armed for an Enrollment with these facts, as of `now`. */
export function planNudges(facts: NudgeFacts, now: Date): NudgePlan {
  if (facts.refundHeld || facts.motivationMuted) return NOTHING_ARMED;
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
    inactive: finished ? null : planInactive(facts, now),
  };
}

/**
 * The due times of a generation armed from `armedAt` that the budget still
 * covers, in order: +7 d, then +21 d, less the steps used before it.
 */
function inactiveSteps(facts: InactiveFacts, armedAt: string): Date[] {
  const left = Math.max(0, INACTIVE_BUDGET - facts.inactiveNudgesUsed);
  return INACTIVE_AFTER_MS.slice(0, left).map(
    (afterMs) => new Date(Date.parse(armedAt) + afterMs)
  );
}

/**
 * Inactive's live generation. A step whose due time has passed is used up
 * and goes as null. Nothing is live before the first activity, or once every
 * step the budget covers is used up.
 */
function planInactive(facts: InactiveFacts, now: Date): InactivePlan | null {
  if (facts.inactiveArmedAt === null) return null;
  const [first = null, second = null] = inactiveSteps(
    facts,
    facts.inactiveArmedAt
  ).map((dueAt) => live(dueAt, now));
  if (first === null && second === null) return null;
  return {
    generation: facts.inactiveGeneration,
    firstDueAt: first,
    secondDueAt: second,
  };
}

/**
 * Re-arms Inactive from `lastActiveAt`: the columns to write for generation
 * n+1, between `armedNudges` and `armNudges`. A step of generation n that
 * fell due before `lastActiveAt` is used (delivered, held back or muted:
 * Cadence never asks Knock), so it joins `inactiveNudgesUsed`. A step due
 * after it is superseded by the new generation's. The new generation's own
 * passed due times are used up by `planNudges`. Null before the first
 * activity, since a Student who never started gets no Inactive nudge.
 *
 * #35 / #41: a declined Refund Request or an unmute re-arms with this too.
 */
export function rearmInactive(
  facts: InactiveFacts & Pick<NudgeFacts, "lastActiveAt">
): InactiveFacts | null {
  if (facts.lastActiveAt === null) return null;
  const lastActive = Date.parse(facts.lastActiveAt);
  const usedBefore =
    facts.inactiveArmedAt === null
      ? 0
      : inactiveSteps(facts, facts.inactiveArmedAt).filter(
          (dueAt) => dueAt.getTime() <= lastActive
        ).length;
  return {
    inactiveArmedAt: facts.lastActiveAt,
    inactiveNudgesUsed: Math.min(
      INACTIVE_BUDGET,
      facts.inactiveNudgesUsed + usedBefore
    ),
    inactiveGeneration: facts.inactiveGeneration + 1,
  };
}

/**
 * Whether activity at `now` re-arms Inactive: the first activity always does,
 * later activity at most once an hour after the live generation's armed-from
 * time. So a nudge may fire up to an hour before a full 7 days.
 */
function activityRearmsInactive(facts: InactiveFacts, now: Date): boolean {
  return (
    facts.inactiveArmedAt === null ||
    now.getTime() - Date.parse(facts.inactiveArmedAt) >= INACTIVE_REARM_EVERY_MS
  );
}

/**
 * Whether the Student has an Open Refund Request on an Individual Purchase of
 * the course, leaving out `exceptRefundRequestId`. A Team Licence (the
 * Purchase that granted Seats) holds nothing back.
 */
function refundHeld(
  tx: Queryable,
  userId: number,
  courseId: number,
  exceptRefundRequestId?: number
): boolean {
  const open = tx
    .select({ id: refunds.id })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .where(
      and(
        eq(refunds.status, RefundStatus.Open),
        eq(purchases.userId, userId),
        eq(purchases.courseId, courseId),
        notExists(
          tx
            .select({ id: coupons.id })
            .from(coupons)
            .where(eq(coupons.purchaseId, purchases.id))
        ),
        exceptRefundRequestId === undefined
          ? undefined
          : ne(refunds.id, exceptRefundRequestId)
      )
    )
    .limit(1)
    .get();
  return open !== undefined;
}

/** The Enrollment row, plus the facts that live elsewhere (the Refund hold). */
function getEnrollment(tx: Queryable, enrollmentId: number) {
  const enrollment = tx
    .select()
    .from(enrollments)
    .where(eq(enrollments.id, enrollmentId))
    .get();
  if (!enrollment) throw new Error("Enrollment not found");
  return {
    ...enrollment,
    refundHeld: refundHeld(tx, enrollment.userId, enrollment.courseId),
  };
}

/** The Student's Enrollments on the course. */
function enrollmentIdsOn(tx: Queryable, userId: number, courseId: number) {
  return tx
    .select({ id: enrollments.id })
    .from(enrollments)
    .where(
      and(eq(enrollments.userId, userId), eq(enrollments.courseId, courseId))
    )
    .all()
    .map((row) => row.id);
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

function inactiveKey(enrollmentId: number, generation: number) {
  return `inactive:${enrollmentId}:${generation}`;
}

function getCourse(tx: Queryable, courseId: number) {
  const course = tx
    .select({ id: courses.id, title: courses.title, slug: courses.slug })
    .from(courses)
    .where(eq(courses.id, courseId))
    .get();
  if (!course) throw new Error("Course not found");
  return course;
}

/** The course's lessons, in course order. */
function courseLessons(tx: Queryable, courseId: number) {
  return tx
    .select({ id: lessons.id, title: lessons.title })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .orderBy(asc(modules.position), asc(lessons.position), asc(lessons.id));
}

function firstLesson(tx: Queryable, courseId: number) {
  return courseLessons(tx, courseId).limit(1).get();
}

/**
 * The Student's next incomplete lesson on the course, in course order, or
 * the first lesson if every one is complete.
 */
function nextIncompleteLesson(tx: Queryable, userId: number, courseId: number) {
  const all = courseLessons(tx, courseId).all();
  const completed = new Set(
    tx
      .select({ lessonId: lessonProgress.lessonId })
      .from(lessonProgress)
      .where(
        and(
          eq(lessonProgress.userId, userId),
          eq(lessonProgress.status, LessonProgressStatus.Completed)
        )
      )
      .all()
      .map((row) => row.lessonId)
  );
  return all.find((lesson) => !completed.has(lesson.id)) ?? all[0];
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

  // A generation's due times never change, so the only change is to another
  // generation (or none): cancel n, then trigger n+1, with rotating keys.
  if (
    armed.inactive &&
    armed.inactive.generation !== plan.inactive?.generation
  ) {
    enqueueCancel(tx, now, {
      workflow: "inactive",
      cancellationKey: inactiveKey(enrollment.id, armed.inactive.generation),
      recipientIds: [enrollment.userId],
      lane,
    });
  }

  if (plan.notStarted && plan.notStarted.dueAt !== armed.notStarted?.dueAt) {
    triggerNotStarted(tx, now, enrollment, plan.notStarted.dueAt);
  }

  if (
    plan.inactive &&
    plan.inactive.generation !== armed.inactive?.generation
  ) {
    triggerInactive(tx, now, enrollment, plan.inactive);
  }
}

function triggerNotStarted(
  tx: Queryable,
  now: Date,
  enrollment: Enrollment,
  dueAt: string
) {
  const course = getCourse(tx, enrollment.courseId);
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

function triggerInactive(
  tx: Queryable,
  now: Date,
  enrollment: Enrollment,
  plan: InactivePlan
) {
  const course = getCourse(tx, enrollment.courseId);
  // A course with no lessons has nowhere to pick up from, so nothing is sent.
  // A later cancel for the generation that never went is harmless.
  const lesson = nextIncompleteLesson(tx, enrollment.userId, course.id);
  if (!lesson) return;

  enqueueTrigger(tx, now, {
    workflow: "inactive",
    recipientIds: [enrollment.userId],
    actorId: null,
    data: {
      url: `/courses/${course.slug}/lessons/${lesson.id}`,
      course_id: String(course.id),
      course_title: course.title,
      enrollment_id: String(enrollment.id),
      lesson_title: lesson.title,
      first_due_at: plan.firstDueAt,
      second_due_at: plan.secondDueAt,
    },
    cancellationKey: inactiveKey(enrollment.id, plan.generation),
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
 * and re-arms. The first activity cancels Not started and arms Inactive;
 * later activity re-arms Inactive at most once an hour. Someone with no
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

  for (const id of enrollmentIdsOn(tx, input.userId, lesson.courseId)) {
    const enrollment = getEnrollment(tx, id);
    const armed = planNudges(enrollment, now);
    const lastActiveAt = now.toISOString();
    const rearm = activityRearmsInactive(enrollment, now)
      ? rearmInactive({ ...enrollment, lastActiveAt })
      : null;
    tx.update(enrollments)
      .set({ lastActiveAt, ...rearm })
      .where(eq(enrollments.id, id))
      .run();
    armNudges(tx, now, id, armed);
  }
}

/**
 * A Refund Request was raised on an Individual Purchase: holds back the
 * Student's nudges on the course, cancelling what is armed on each of their
 * Enrollments' lanes. Call it after the request is written.
 */
export function refundHoldStarted(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; userId: number; courseId: number }
) {
  for (const id of enrollmentIdsOn(tx, input.userId, input.courseId)) {
    // Before this request, the hold was on only if another one held it.
    const armed = planNudges(
      {
        ...getEnrollment(tx, id),
        refundHeld: refundHeld(
          tx,
          input.userId,
          input.courseId,
          input.refundRequestId
        ),
      },
      now
    );
    armNudges(tx, now, id, armed);
  }
}

/**
 * A Refund Request on an Individual Purchase was decided: lifts its hold on
 * the Student's Enrollments still on the course (each one on a decline; on an
 * approval, only one kept through a Claimed Seat). Inactive re-arms as a new
 * generation from `lastActiveAt`, and the due times that passed while the
 * request was Open are used up. Call it after the decision is written.
 */
export function refundHoldLifted(
  tx: Queryable,
  now: Date,
  input: { userId: number; courseId: number }
) {
  for (const id of enrollmentIdsOn(tx, input.userId, input.courseId)) {
    const enrollment = getEnrollment(tx, id);
    // While the request was Open, nothing was armed.
    const armed = planNudges({ ...enrollment, refundHeld: true }, now);
    const rearm = rearmInactive(enrollment);
    if (rearm) {
      tx.update(enrollments).set(rearm).where(eq(enrollments.id, id)).run();
    }
    armNudges(tx, now, id, armed);
  }
}

/**
 * Sets the Motivation mute on each of the Student's Enrollments on the
 * course, then re-arms. An Enrollment already in that state is left alone.
 * Returns how many Enrollments the Student has on the course.
 */
function setMotivationMuted(
  tx: Queryable,
  now: Date,
  input: { userId: number; courseId: number },
  muted: boolean
): number {
  const ids = enrollmentIdsOn(tx, input.userId, input.courseId);
  for (const id of ids) {
    const enrollment = getEnrollment(tx, id);
    if (enrollment.motivationMuted === muted) continue;
    const armed = planNudges(enrollment, now);
    // Unmuting starts a new Inactive generation (never the cancelled key).
    const rearm = muted ? null : rearmInactive(enrollment);
    tx.update(enrollments)
      .set({ motivationMuted: muted, ...rearm })
      .where(eq(enrollments.id, id))
      .run();
    armNudges(tx, now, id, armed);
  }
  return ids.length;
}

/**
 * Motivation muted for a course: cancels Not started and Inactive on each of
 * the Student's Enrollments' lanes, and stops halfway and Course completed
 * for the course. Returns how many Enrollments the Student has on it (0:
 * nothing was muted).
 */
export function courseMotivationMuted(
  tx: Queryable,
  now: Date,
  input: { userId: number; courseId: number }
): number {
  return setMotivationMuted(tx, now, input, true);
}

/**
 * Motivation unmuted for a course: re-arms through the arming function.
 * Inactive re-arms as a new generation from `lastActiveAt`, so the due times
 * that passed while muted are used up and nothing is sent in a burst; Not
 * started is triggered again if its due time is still to come. Halfway and
 * Course completed reached while muted stay unsent. Returns how many
 * Enrollments the Student has on the course.
 */
export function courseMotivationUnmuted(
  tx: Queryable,
  now: Date,
  input: { userId: number; courseId: number }
): number {
  return setMotivationMuted(tx, now, input, false);
}

/** The courses the Student has muted, by title. */
export function mutedCourses(tx: Queryable, userId: number) {
  return tx
    .selectDistinct({ courseId: courses.id, title: courses.title })
    .from(enrollments)
    .innerJoin(courses, eq(enrollments.courseId, courses.id))
    .where(
      and(eq(enrollments.userId, userId), eq(enrollments.motivationMuted, true))
    )
    .orderBy(asc(courses.title), asc(courses.id))
    .all();
}
