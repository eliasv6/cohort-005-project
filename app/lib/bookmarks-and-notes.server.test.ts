import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import {
  MAX_NOTE_LENGTH,
  getNote,
  isBookmarked,
  listBookmarks,
  listNotes,
  saveNote,
  toggleBookmark,
} from "./bookmarks-and-notes.server";

type TestDb = ReturnType<typeof createTestDb>;

const DAY_ONE = new Date(2026, 9, 6, 12, 0, 0);
const DAY_TWO = new Date(2026, 9, 7, 12, 0, 0);
const DAY_THREE = new Date(2026, 9, 8, 12, 0, 0);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let firstLessonId: number;
let secondLessonId: number;
let otherStudentId: number;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);

  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();

  firstLessonId = db
    .insert(schema.lessons)
    .values({ moduleId: module.id, title: "Lesson 1", position: 1 })
    .returning()
    .get().id;
  secondLessonId = db
    .insert(schema.lessons)
    .values({ moduleId: module.id, title: "Lesson 2", position: 2 })
    .returning()
    .get().id;

  otherStudentId = db
    .insert(schema.users)
    .values({
      name: "Other Student",
      email: "other@example.com",
      role: schema.UserRole.Student,
    })
    .returning()
    .get().id;
});

describe("bookmarks", () => {
  it("bookmarks a lesson, then removes the bookmark on the second toggle", () => {
    expect(toggleBookmark(db, base.user.id, firstLessonId, DAY_ONE)).toBe(true);
    expect(isBookmarked(db, base.user.id, firstLessonId)).toBe(true);

    expect(toggleBookmark(db, base.user.id, firstLessonId, DAY_TWO)).toBe(
      false
    );
    expect(isBookmarked(db, base.user.id, firstLessonId)).toBe(false);
  });

  it("lists a student's bookmarks newest first, labelled with the lesson's course and module", () => {
    toggleBookmark(db, base.user.id, firstLessonId, DAY_ONE);
    toggleBookmark(db, base.user.id, secondLessonId, DAY_TWO);

    expect(listBookmarks(db, base.user.id)).toMatchObject([
      {
        lessonId: secondLessonId,
        lessonTitle: "Lesson 2",
        moduleTitle: "Basics",
        courseTitle: "Test Course",
        courseSlug: "test-course",
        createdAt: DAY_TWO.toISOString(),
      },
      { lessonId: firstLessonId, lessonTitle: "Lesson 1" },
    ]);
  });

  it("does not show one student's bookmarks to another", () => {
    toggleBookmark(db, otherStudentId, firstLessonId, DAY_ONE);

    expect(isBookmarked(db, base.user.id, firstLessonId)).toBe(false);
    expect(listBookmarks(db, base.user.id)).toEqual([]);
  });
});

describe("notes", () => {
  it("saves a note with the body trimmed", () => {
    expect(
      saveNote(
        db,
        base.user.id,
        firstLessonId,
        "  Revisit generics.  ",
        DAY_ONE
      )
    ).toEqual({ ok: true });

    expect(getNote(db, base.user.id, firstLessonId)).toEqual({
      body: "Revisit generics.",
      updatedAt: DAY_ONE.toISOString(),
    });
  });

  it("keeps one note per student per lesson, replacing the body on a second save", () => {
    saveNote(db, base.user.id, firstLessonId, "First draft", DAY_ONE);
    saveNote(db, base.user.id, firstLessonId, "Second draft", DAY_TWO);

    expect(listNotes(db, base.user.id)).toMatchObject([
      { body: "Second draft", updatedAt: DAY_TWO.toISOString() },
    ]);
  });

  it("deletes the note when it is saved empty", () => {
    saveNote(db, base.user.id, firstLessonId, "Something", DAY_ONE);

    expect(saveNote(db, base.user.id, firstLessonId, "   ", DAY_TWO)).toEqual({
      ok: true,
    });
    expect(getNote(db, base.user.id, firstLessonId)).toBeUndefined();
  });

  it("refuses a note over 5,000 characters and keeps the earlier one", () => {
    saveNote(db, base.user.id, firstLessonId, "Keep me", DAY_ONE);

    expect(
      saveNote(
        db,
        base.user.id,
        firstLessonId,
        "x".repeat(MAX_NOTE_LENGTH + 1),
        DAY_TWO
      )
    ).toEqual({ ok: false, error: "A note can be at most 5,000 characters." });
    expect(getNote(db, base.user.id, firstLessonId)?.body).toBe("Keep me");
  });

  it("lists a student's notes most recently edited first, and only their own", () => {
    saveNote(db, base.user.id, firstLessonId, "On lesson 1", DAY_ONE);
    saveNote(db, base.user.id, secondLessonId, "On lesson 2", DAY_TWO);
    saveNote(db, base.user.id, firstLessonId, "On lesson 1, edited", DAY_THREE);
    saveNote(db, otherStudentId, firstLessonId, "Not yours", DAY_THREE);

    expect(listNotes(db, base.user.id)).toMatchObject([
      {
        lessonId: firstLessonId,
        lessonTitle: "Lesson 1",
        courseSlug: "test-course",
        body: "On lesson 1, edited",
      },
      { lessonId: secondLessonId, body: "On lesson 2" },
    ]);
  });
});
