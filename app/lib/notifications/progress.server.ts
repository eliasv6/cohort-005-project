import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  courses,
  enrollments,
  lessonProgress,
  lessons,
  LessonProgressStatus,
  modules,
} from "~/db/schema";
import type { Queryable } from "~/db/types";
import { bumpCourseActivity } from "./course-activity.server";
import { armedNudges, armNudges } from "./nudges.server";
import { enqueueTrigger } from "./outbox.server";

// ─── Your progress events ───
// Progress is lessons completed ÷ the lessons the course has now. The first
// time an Enrollment's Progress reaches 50%, `halfwayAt` is stamped and
// halfway (type 7) is sent. The first time it reaches 100%, `completedAt` is
// stamped and course-completed (type 9) is sent. Both stamps stay set, so
// neither Notification repeats when lessons are added and Progress drops.
// While the Student has muted Motivation for the course, both are stamped
// silently and never sent, not even after unmuting.

type Enrollment = typeof enrollments.$inferSelect;
type Course = { id: number; title: string; slug: string };
type CourseLesson = { id: number; title: string };

function getCourse(tx: Queryable, courseId: number): Course | undefined {
  return tx
    .select({ id: courses.id, title: courses.title, slug: courses.slug })
    .from(courses)
    .where(eq(courses.id, courseId))
    .get();
}

/** The course's current lessons, in course order. */
function getCourseLessons(tx: Queryable, courseId: number): CourseLesson[] {
  return tx
    .select({ id: lessons.id, title: lessons.title })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .orderBy(asc(modules.position), asc(lessons.position), asc(lessons.id))
    .all();
}

/** When the Student completed each of these lessons, by lesson id. */
function getCompletions(
  tx: Queryable,
  userId: number,
  lessonIds: number[]
): Map<number, string> {
  if (lessonIds.length === 0) return new Map();
  const rows = tx
    .select({
      lessonId: lessonProgress.lessonId,
      completedAt: lessonProgress.completedAt,
    })
    .from(lessonProgress)
    .where(
      and(
        eq(lessonProgress.userId, userId),
        eq(lessonProgress.status, LessonProgressStatus.Completed),
        inArray(lessonProgress.lessonId, lessonIds)
      )
    )
    .all();
  return new Map(rows.map((row) => [row.lessonId, row.completedAt ?? ""]));
}

/** The 50% and 100% check for one Enrollment, sending what it newly reaches. */
function recheckEnrollment(
  tx: Queryable,
  now: Date,
  enrollment: Enrollment,
  course: Course,
  courseLessons: CourseLesson[]
) {
  if (enrollment.completedAt !== null || courseLessons.length === 0) return;

  const completions = getCompletions(
    tx,
    enrollment.userId,
    courseLessons.map((lesson) => lesson.id)
  );
  const completedCount = completions.size;
  const reachedHalfway = completedCount * 2 >= courseLessons.length;
  const reachedCompleted = completedCount === courseLessons.length;
  if (!reachedHalfway) return;
  if (enrollment.halfwayAt !== null && !reachedCompleted) return;

  const stampedAt = now.toISOString();
  const armed = armedNudges(tx, now, enrollment.id);
  tx.update(enrollments)
    .set({
      halfwayAt: enrollment.halfwayAt ?? stampedAt,
      ...(reachedCompleted ? { completedAt: stampedAt } : {}),
    })
    .where(eq(enrollments.id, enrollment.id))
    .run();
  // Completed cancels the time-based nudges.
  if (reachedCompleted) armNudges(tx, now, enrollment.id, armed);

  const common = {
    course_id: String(course.id),
    course_title: course.title,
    enrollment_id: String(enrollment.id),
  };

  if (reachedCompleted) {
    bumpCourseActivity(tx, now, {
      courseId: course.id,
      actorId: enrollment.userId,
      completions: 1,
    });
    if (enrollment.motivationMuted) return;
    const latest = latestCompletion(courseLessons, completions);
    enqueueTrigger(tx, now, {
      workflow: "course-completed",
      recipientIds: [enrollment.userId],
      actorId: null,
      data: {
        ...common,
        url: `/courses/${course.slug}#rate`,
        lesson_title: latest.title,
      },
    });
    return;
  }

  if (enrollment.motivationMuted) return;
  const next = courseLessons.find((lesson) => !completions.has(lesson.id));
  if (!next) return;
  enqueueTrigger(tx, now, {
    workflow: "halfway",
    recipientIds: [enrollment.userId],
    actorId: null,
    data: {
      ...common,
      url: `/courses/${course.slug}/lessons/${next.id}`,
      lesson_title: next.title,
    },
  });
}

/** The lesson completed last; on a tie, the later one in course order. */
function latestCompletion(
  courseLessons: CourseLesson[],
  completions: Map<number, string>
): CourseLesson {
  return courseLessons.reduce((latest, lesson) =>
    (completions.get(lesson.id) ?? "") >= (completions.get(latest.id) ?? "")
      ? lesson
      : latest
  );
}

function recheckCourse(
  tx: Queryable,
  now: Date,
  courseId: number,
  userId?: number
) {
  const course = getCourse(tx, courseId);
  if (!course) return;

  const open = tx
    .select()
    .from(enrollments)
    .where(
      and(
        eq(enrollments.courseId, courseId),
        isNull(enrollments.completedAt),
        userId === undefined ? undefined : eq(enrollments.userId, userId)
      )
    )
    .orderBy(asc(enrollments.id))
    .all();
  if (open.length === 0) return;

  const courseLessons = getCourseLessons(tx, courseId);
  for (const enrollment of open) {
    recheckEnrollment(tx, now, enrollment, course, courseLessons);
  }
}

/**
 * Lesson completed: re-checks the Student's Enrollment on the lesson's course,
 * sending halfway or course-completed the first time Progress reaches 50% or
 * 100%. Someone with no Enrollment on the course gets nothing.
 */
export function lessonCompleted(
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

  recheckCourse(tx, now, lesson.courseId, input.userId);
}

/**
 * Lessons deleted from a course (one lesson, or a whole module): re-checks
 * every Enrollment on the course, with Notifications. Deleting a Student's
 * last incomplete lesson completes their Enrollment.
 */
export function lessonsDeleted(
  tx: Queryable,
  now: Date,
  input: { courseId: number }
) {
  recheckCourse(tx, now, input.courseId);
}
