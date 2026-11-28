import { eq, sql } from "drizzle-orm";
import { courseActivity, courses } from "~/db/schema";
import type { Queryable } from "~/db/types";
import { enqueueCourseActivity } from "./outbox.server";

// ─── Course Activity events (type 12) ───
// A new Enrollment, a rating created or changed, or a Completion bumps the
// course's Instructor's open summary: it updates the counters, then enqueues
// a send that carries no counts. The drainer does the rest (see
// course-activity-send.server.ts). Losing an Enrollment does nothing, so the
// counts never go down. Nobody is told about their own action. A new
// Enrollment bumps through `enrollmentCreated` in nudges.server.ts, which
// also arms Not started.

type Bump = { newEnrollments?: number; completions?: number };

/**
 * Bumps the Instructor's open Course Activity summary for a course, after an
 * event by `actorId`. Creates the summary's counters at the first bump, so
 * the first summary starts at zero.
 */
export function bumpCourseActivity(
  tx: Queryable,
  now: Date,
  input: { courseId: number; actorId: number } & Bump
) {
  const course = tx
    .select({ instructorId: courses.instructorId })
    .from(courses)
    .where(eq(courses.id, input.courseId))
    .get();
  if (!course) throw new Error("Course not found");
  if (course.instructorId === input.actorId) return;

  const newEnrollments = input.newEnrollments ?? 0;
  const completions = input.completions ?? 0;
  const at = now.toISOString();

  tx.insert(courseActivity)
    .values({
      instructorId: course.instructorId,
      courseId: input.courseId,
      since: at,
      newEnrollments,
      completions,
      pendingSince: at,
    })
    .onConflictDoUpdate({
      target: [courseActivity.instructorId, courseActivity.courseId],
      set: {
        newEnrollments: sql`${courseActivity.newEnrollments} + ${newEnrollments}`,
        completions: sql`${courseActivity.completions} + ${completions}`,
        pendingSince: sql`coalesce(${courseActivity.pendingSince}, ${at})`,
      },
    })
    .run();

  enqueueCourseActivity(tx, now, {
    instructorId: course.instructorId,
    courseId: input.courseId,
  });
}

/**
 * Rating created or changed: bumps type 12. The summary's ratings are worked
 * out at send time, one per Student at their current value.
 */
export function ratingSaved(
  tx: Queryable,
  now: Date,
  input: { userId: number; courseId: number }
) {
  bumpCourseActivity(tx, now, {
    courseId: input.courseId,
    actorId: input.userId,
  });
}
