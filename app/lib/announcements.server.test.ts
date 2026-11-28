import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import {
  ANNOUNCE_FORM_SHIPPED_AT,
  getAnnounceForm,
  sendAnnouncement,
} from "./announcements.server";

type TestDb = ReturnType<typeof createTestDb>;

const SHIPPED = new Date(ANNOUNCE_FORM_SHIPPED_AT);

function daysAfterShip(days: number) {
  return new Date(SHIPPED.getTime() + days * 24 * 60 * 60 * 1000);
}

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
});

function addModule(title: string, position: number) {
  return db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title, position })
    .returning()
    .get();
}

function addLesson(
  moduleId: number,
  title: string,
  position: number,
  createdAt: Date
) {
  return db
    .insert(schema.lessons)
    .values({ moduleId, title, position, createdAt: createdAt.toISOString() })
    .returning()
    .get();
}

function announce(lessonIds: number[], at: Date) {
  return sendAnnouncement(db, at, {
    courseId: base.course.id,
    senderId: base.instructor.id,
    lessonIds,
    note: null,
  });
}

function form() {
  return getAnnounceForm(db, {
    courseId: base.course.id,
    senderId: base.instructor.id,
  });
}

function ticked() {
  return form()
    .modules.flatMap((module) => module.lessons)
    .filter((lesson) => lesson.preTicked)
    .map((lesson) => lesson.title);
}

describe("the Announce form", () => {
  it("groups every lesson under its module, in course order", () => {
    const second = addModule("Joins", 2);
    const first = addModule("Basics", 1);
    addLesson(second.id, "Outer joins", 2, daysAfterShip(-30));
    addLesson(second.id, "Joins 101", 1, daysAfterShip(-30));
    addLesson(first.id, "Intro", 1, daysAfterShip(-30));

    expect(
      form().modules.map((module) => ({
        title: module.title,
        lessons: module.lessons.map((lesson) => lesson.title),
      }))
    ).toEqual([
      { title: "Basics", lessons: ["Intro"] },
      { title: "Joins", lessons: ["Joins 101", "Outer joins"] },
    ]);
  });

  it("pre-ticks only lessons created since the form shipped on a course's first Announcement", () => {
    const module = addModule("Basics", 1);
    addLesson(module.id, "Old lesson", 1, daysAfterShip(-30));
    addLesson(module.id, "New lesson", 2, daysAfterShip(2));

    expect(ticked()).toEqual(["New lesson"]);
  });

  it("pre-ticks the lessons added since the last Announcement, and leaves announced ones unticked", () => {
    const module = addModule("Basics", 1);
    const first = addLesson(module.id, "First", 1, daysAfterShip(1));
    const second = addLesson(module.id, "Second", 2, daysAfterShip(1));
    announce([first.id], daysAfterShip(3));
    addLesson(module.id, "Third", 3, daysAfterShip(5));

    expect(ticked()).toEqual(["Third"]);
    const lessons = form().modules.flatMap((m) => m.lessons);
    expect(
      lessons.map((lesson) => [lesson.title, lesson.announcedBefore])
    ).toEqual([
      ["First", true],
      ["Second", false],
      ["Third", false],
    ]);
    expect(lessons.some((lesson) => lesson.id === second.id)).toBe(true);
  });

  it("counts the Students an Announcement would notify, without the sender", () => {
    const module = addModule("Basics", 1);
    addLesson(module.id, "Intro", 1, daysAfterShip(1));
    db.insert(schema.enrollments)
      .values([
        { userId: base.user.id, courseId: base.course.id },
        { userId: base.instructor.id, courseId: base.course.id },
      ])
      .run();

    expect(form().recipientCount).toBe(1);
  });

  it("lists the latest five Announcements, newest first, with their lessons and Student count", () => {
    const module = addModule("Basics", 1);
    const lessons = Array.from({ length: 6 }, (_, i) =>
      addLesson(module.id, `Lesson ${i + 1}`, i + 1, daysAfterShip(1))
    );
    db.insert(schema.enrollments)
      .values({ userId: base.user.id, courseId: base.course.id })
      .run();
    lessons.forEach((lesson, i) => announce([lesson.id], daysAfterShip(i + 2)));

    const history = form().history;
    expect(
      history.map((entry) => [entry.lessonTitles, entry.recipientCount])
    ).toEqual([
      [["Lesson 6"], 1],
      [["Lesson 5"], 1],
      [["Lesson 4"], 1],
      [["Lesson 3"], 1],
      [["Lesson 2"], 1],
    ]);
    expect(history[0]?.sentAt).toBe(daysAfterShip(7).toISOString());
  });
});
