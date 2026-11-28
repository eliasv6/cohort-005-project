import { and, asc, eq, inArray, ne } from "drizzle-orm";
import {
  announcementLessons,
  announcements,
  courses,
  enrollments,
  lessons,
} from "~/db/schema";
import type { Queryable } from "~/db/types";
import { enqueueBulkArchive, enqueueTrigger } from "./outbox.server";

// ─── New material events ───
// An Announcement sends New material (type 3) to every Student with an
// Enrollment on the course, and its Unread Notifications are archived once
// every lesson it announced has been deleted.

/** Knock takes at most 1,000 recipients per trigger. */
const MAX_RECIPIENTS_PER_TRIGGER = 1000;

/**
 * Who an Announcement on the course would notify now: every Student with an
 * Enrollment on it (Completed ones and those with an Open Refund Request
 * too), except the sender.
 */
export function newMaterialRecipientIds(
  db: Queryable,
  input: { courseId: number; senderId: number }
): number[] {
  return db
    .selectDistinct({ userId: enrollments.userId })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.courseId, input.courseId),
        ne(enrollments.userId, input.senderId)
      )
    )
    .orderBy(asc(enrollments.userId))
    .all()
    .map((row) => row.userId);
}

/**
 * Announcement sent: enqueues New material for the Announcement's recipients,
 * at most 1,000 per trigger. Returns how many Students it notifies.
 */
export function announcementSent(
  tx: Queryable,
  now: Date,
  input: { announcementId: number }
): { recipientCount: number } {
  const announcement = tx
    .select({
      id: announcements.id,
      senderId: announcements.senderId,
      note: announcements.note,
      courseId: courses.id,
      courseTitle: courses.title,
      courseSlug: courses.slug,
    })
    .from(announcements)
    .innerJoin(courses, eq(announcements.courseId, courses.id))
    .where(eq(announcements.id, input.announcementId))
    .get();
  if (!announcement) throw new Error("Announcement not found");

  const announced = tx
    .select({
      lessonId: announcementLessons.lessonId,
      title: announcementLessons.lessonTitle,
    })
    .from(announcementLessons)
    .where(eq(announcementLessons.announcementId, announcement.id))
    .orderBy(asc(announcementLessons.position))
    .all();
  const first = announced[0];
  if (!first) throw new Error("An Announcement needs at least one lesson");

  const recipientIds = newMaterialRecipientIds(tx, {
    courseId: announcement.courseId,
    senderId: announcement.senderId,
  });

  for (let i = 0; i < recipientIds.length; i += MAX_RECIPIENTS_PER_TRIGGER) {
    enqueueTrigger(tx, now, {
      workflow: "new-material",
      recipientIds: recipientIds.slice(i, i + MAX_RECIPIENTS_PER_TRIGGER),
      actorId: announcement.senderId,
      data: {
        url: `/courses/${announcement.courseSlug}/lessons/${first.lessonId}`,
        course_id: String(announcement.courseId),
        course_title: announcement.courseTitle,
        announcement_id: String(announcement.id),
        lessons: announced.map((lesson) => ({
          id: String(lesson.lessonId),
          title: lesson.title,
        })),
        note: announcement.note,
      },
    });
  }

  return { recipientCount: recipientIds.length };
}

/**
 * An announced lesson was deleted (called after the delete, in its
 * transaction). Each Announcement of that lesson whose lessons are now all
 * gone has its Unread New material Notifications archived. A partly deleted
 * Announcement keeps its snapshotted list, and read ones stay in history.
 */
export function announcedLessonDeleted(
  tx: Queryable,
  now: Date,
  input: { lessonId: number }
) {
  const affected = tx
    .selectDistinct({ announcementId: announcementLessons.announcementId })
    .from(announcementLessons)
    .where(eq(announcementLessons.lessonId, input.lessonId))
    .all()
    .map((row) => row.announcementId);
  if (affected.length === 0) return;

  const stillLive = new Set(
    tx
      .selectDistinct({ announcementId: announcementLessons.announcementId })
      .from(announcementLessons)
      .innerJoin(lessons, eq(announcementLessons.lessonId, lessons.id))
      .where(inArray(announcementLessons.announcementId, affected))
      .all()
      .map((row) => row.announcementId)
  );

  for (const announcementId of affected) {
    if (stillLive.has(announcementId)) continue;
    enqueueBulkArchive(tx, now, {
      workflow: "new-material",
      triggerData: { announcement_id: String(announcementId) },
    });
  }
}
