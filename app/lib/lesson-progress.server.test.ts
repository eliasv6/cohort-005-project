import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { LessonProgressStatus } from "~/db/schema";
import {
  completeLesson,
  markLessonInProgress,
  recordWatchEvent,
} from "./lesson-progress.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date(2026, 9, 6, 12, 0, 0);
const LATER = new Date(2026, 9, 8, 18, 0, 0);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let lessonId: number;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);

  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();

  lessonId = db
    .insert(schema.lessons)
    .values({ moduleId: module.id, title: "Lesson 1", position: 1 })
    .returning()
    .get().id;
});

function student() {
  return { userId: base.user.id, lessonId };
}

describe("opening a lesson", () => {
  it("marks a lesson the Student has not started as in progress", () => {
    const progress = markLessonInProgress(db, NOW, student());

    expect(progress).toMatchObject({
      status: LessonProgressStatus.InProgress,
      completedAt: null,
    });
  });

  it("leaves a completed lesson completed", () => {
    completeLesson(db, NOW, student());

    const progress = markLessonInProgress(db, LATER, student());

    expect(progress).toMatchObject({
      status: LessonProgressStatus.Completed,
      completedAt: NOW.toISOString(),
    });
  });
});

describe("completing a lesson", () => {
  it("completes a lesson never opened, at the injected time", () => {
    const progress = completeLesson(db, NOW, student());

    expect(progress).toMatchObject({
      status: LessonProgressStatus.Completed,
      completedAt: NOW.toISOString(),
    });
  });

  it("completes a lesson already in progress without adding a second row", () => {
    const started = markLessonInProgress(db, NOW, student());

    const completed = completeLesson(db, LATER, student());

    expect(completed).toMatchObject({
      id: started.id,
      status: LessonProgressStatus.Completed,
      completedAt: LATER.toISOString(),
    });
  });
});

describe("recording a watch event", () => {
  it("records where the Student got to, at the injected time", () => {
    const event = recordWatchEvent(db, NOW, {
      userId: base.user.id,
      lessonId,
      eventType: "pause",
      positionSeconds: 42.5,
    });

    expect(event).toMatchObject({
      userId: base.user.id,
      lessonId,
      eventType: "pause",
      positionSeconds: 42.5,
      createdAt: NOW.toISOString(),
    });
  });
});
