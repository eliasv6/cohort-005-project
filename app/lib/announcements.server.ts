import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  announcementLessons,
  announcements,
  lessons,
  modules,
} from "~/db/schema";
import type { Queryable } from "~/db/types";
import * as notifications from "~/lib/notifications.server";

// ─── Announcements ───
// An Instructor announces new or changed lessons to the Students enrolled on
// their course. It is the only way New material reaches Students.

/**
 * The day the Announce form shipped. A course with no Announcement pre-ticks
 * only the lessons created after it, so an established course isn't
 * announced whole. Set it to the real ship day if that is later.
 */
export const ANNOUNCE_FORM_SHIPPED_AT = "2026-11-28T00:00:00.000Z";

/** How many past Announcements the editor lists. */
const HISTORY_LENGTH = 5;

type Announcement = typeof announcements.$inferSelect;

function getCourseLessons(db: Queryable, courseId: number) {
  return db
    .select({
      id: lessons.id,
      title: lessons.title,
      createdAt: lessons.createdAt,
      moduleId: modules.id,
      moduleTitle: modules.title,
    })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .orderBy(asc(modules.position), asc(lessons.position), asc(lessons.id))
    .all();
}

export type SendAnnouncementInput = {
  courseId: number;
  senderId: number;
  lessonIds: number[];
  /** Optional; blank counts as no note. */
  note: string | null;
};

/**
 * Records an Announcement of the given lessons and notifies every Student
 * with an Enrollment on the course now, except the sender. Throws if no
 * lesson is picked or a picked lesson isn't on the course.
 */
export function sendAnnouncement(
  db: Queryable,
  now: Date,
  input: SendAnnouncementInput
): Announcement {
  const picked = new Set(input.lessonIds);
  if (picked.size === 0) {
    throw new Error("Pick at least one lesson to announce.");
  }
  const note = input.note?.trim() || null;

  return db.transaction((tx) => {
    const announced = getCourseLessons(tx, input.courseId).filter((lesson) =>
      picked.has(lesson.id)
    );
    if (announced.length !== picked.size) {
      throw new Error("Every announced lesson must be on this course.");
    }

    const announcement = tx
      .insert(announcements)
      .values({
        courseId: input.courseId,
        senderId: input.senderId,
        note,
        sentAt: now.toISOString(),
        recipientCount: 0,
      })
      .returning()
      .get();

    tx.insert(announcementLessons)
      .values(
        announced.map((lesson, index) => ({
          announcementId: announcement.id,
          lessonId: lesson.id,
          lessonTitle: lesson.title,
          position: index + 1,
        }))
      )
      .run();

    const { recipientCount } = notifications.announcementSent(tx, now, {
      announcementId: announcement.id,
    });

    return tx
      .update(announcements)
      .set({ recipientCount })
      .where(eq(announcements.id, announcement.id))
      .returning()
      .get();
  });
}

export type AnnounceFormLesson = {
  id: number;
  title: string;
  /** Added since the last Announcement (or the form's ship date) and never announced. */
  preTicked: boolean;
  announcedBefore: boolean;
};

export type AnnounceForm = {
  modules: { id: number; title: string; lessons: AnnounceFormLesson[] }[];
  /** How many Students an Announcement sent now by `senderId` would notify. */
  recipientCount: number;
  /** The latest Announcements, newest first. */
  history: {
    id: number;
    sentAt: string;
    note: string | null;
    recipientCount: number;
    lessonTitles: string[];
  }[];
};

/** Everything the course editor's Announce form and history show. */
export function getAnnounceForm(
  db: Queryable,
  input: { courseId: number; senderId: number }
): AnnounceForm {
  const history = db
    .select()
    .from(announcements)
    .where(eq(announcements.courseId, input.courseId))
    .orderBy(desc(announcements.sentAt), desc(announcements.id))
    .limit(HISTORY_LENGTH)
    .all();
  const baseline = history[0]?.sentAt ?? ANNOUNCE_FORM_SHIPPED_AT;

  const courseLessons = getCourseLessons(db, input.courseId);
  const announcedIds = new Set(
    courseLessons.length === 0
      ? []
      : db
          .selectDistinct({ lessonId: announcementLessons.lessonId })
          .from(announcementLessons)
          .innerJoin(
            announcements,
            eq(announcementLessons.announcementId, announcements.id)
          )
          .where(
            and(
              eq(announcements.courseId, input.courseId),
              inArray(
                announcementLessons.lessonId,
                courseLessons.map((lesson) => lesson.id)
              )
            )
          )
          .all()
          .map((row) => row.lessonId)
  );

  const formModules: AnnounceForm["modules"] = [];
  for (const lesson of courseLessons) {
    let module = formModules.at(-1);
    if (!module || module.id !== lesson.moduleId) {
      module = { id: lesson.moduleId, title: lesson.moduleTitle, lessons: [] };
      formModules.push(module);
    }
    const announcedBefore = announcedIds.has(lesson.id);
    module.lessons.push({
      id: lesson.id,
      title: lesson.title,
      announcedBefore,
      preTicked: !announcedBefore && lesson.createdAt > baseline,
    });
  }

  const historyLessons =
    history.length === 0
      ? []
      : db
          .select({
            announcementId: announcementLessons.announcementId,
            title: announcementLessons.lessonTitle,
          })
          .from(announcementLessons)
          .where(
            inArray(
              announcementLessons.announcementId,
              history.map((announcement) => announcement.id)
            )
          )
          .orderBy(asc(announcementLessons.position))
          .all();

  return {
    modules: formModules,
    recipientCount: notifications.newMaterialRecipientIds(db, input).length,
    history: history.map((announcement) => ({
      id: announcement.id,
      sentAt: announcement.sentAt,
      note: announcement.note,
      recipientCount: announcement.recipientCount,
      lessonTitles: historyLessons
        .filter((lesson) => lesson.announcementId === announcement.id)
        .map((lesson) => lesson.title),
    })),
  };
}
