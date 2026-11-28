import { and, eq } from "drizzle-orm";
import { courseRatings, courses } from "~/db/schema";
import type { Queryable } from "~/db/types";
import * as notifications from "~/lib/notifications.server";
import { MAX_RATING, MIN_RATING } from "~/lib/ratings";

export type RateCourseInput = {
  userId: number;
  courseId: number;
  rating: number;
};

/**
 * Saves a Student's star rating of a course, as of `now`: creates it, or
 * changes the one they already gave. Takes the database (or a transaction) and
 * does its writes in one transaction.
 */
export function rateCourse(
  db: Queryable,
  now: Date,
  input: RateCourseInput
): typeof courseRatings.$inferSelect {
  const { userId, courseId, rating } = input;

  if (!Number.isInteger(rating) || rating < MIN_RATING || rating > MAX_RATING) {
    throw new Error(
      `Rating must be a whole number between ${MIN_RATING} and ${MAX_RATING}`
    );
  }

  return db.transaction((tx) => {
    const course = tx
      .select({ id: courses.id })
      .from(courses)
      .where(eq(courses.id, courseId))
      .get();

    if (!course) {
      throw new Error("Course not found");
    }

    const existing = tx
      .select()
      .from(courseRatings)
      .where(
        and(
          eq(courseRatings.userId, userId),
          eq(courseRatings.courseId, courseId)
        )
      )
      .get();

    const saved = existing
      ? tx
          .update(courseRatings)
          .set({ rating, updatedAt: now.toISOString() })
          .where(eq(courseRatings.id, existing.id))
          .returning()
          .get()
      : tx
          .insert(courseRatings)
          .values({
            userId,
            courseId,
            rating,
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          })
          .returning()
          .get();

    notifications.ratingSaved(tx, now, { userId, courseId });
    return saved;
  });
}
