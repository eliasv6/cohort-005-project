import { beforeEach, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { LessonProgressStatus, QuestionType } from "~/db/schema";
import { deleteLesson, deleteModule } from "./curriculum.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date(2026, 9, 6, 12, 0, 0);
const LATER = new Date(2026, 9, 8, 12, 0, 0);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
});

function addModule(title: string, lessonCount: number) {
  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title, position: 1 })
    .returning()
    .get();
  const lessonIds = Array.from(
    { length: lessonCount },
    (_, i) =>
      db
        .insert(schema.lessons)
        .values({
          moduleId: module.id,
          title: `${title} ${i + 1}`,
          position: i + 1,
        })
        .returning()
        .get().id
  );
  return { moduleId: module.id, lessonIds };
}

function lessonsLeft() {
  return db
    .select({ id: schema.lessons.id })
    .from(schema.lessons)
    .all()
    .map((row) => row.id);
}

/** Progress, a watch event, a quiz attempt and a thread on one lesson. */
function addStudentData(lessonId: number) {
  const userId = base.user.id;
  db.insert(schema.lessonProgress)
    .values({
      userId,
      lessonId,
      status: LessonProgressStatus.Completed,
      completedAt: NOW.toISOString(),
    })
    .run();
  db.insert(schema.videoWatchEvents)
    .values({ userId, lessonId, eventType: "pause", positionSeconds: 30 })
    .run();

  const quiz = db
    .insert(schema.quizzes)
    .values({ lessonId, title: "Check", passingScore: 0.5 })
    .returning()
    .get();
  const question = db
    .insert(schema.quizQuestions)
    .values({
      quizId: quiz.id,
      questionText: "True?",
      questionType: QuestionType.TrueFalse,
      position: 1,
    })
    .returning()
    .get();
  const [right] = db
    .insert(schema.quizOptions)
    .values([
      { questionId: question.id, optionText: "Yes", isCorrect: true },
      { questionId: question.id, optionText: "No", isCorrect: false },
    ])
    .returning()
    .all();
  const attempt = db
    .insert(schema.quizAttempts)
    .values({ userId, quizId: quiz.id, score: 1, passed: true })
    .returning()
    .get();
  db.insert(schema.quizAnswers)
    .values({
      attemptId: attempt.id,
      questionId: question.id,
      selectedOptionId: right.id,
    })
    .run();

  const comment = (parentId: number | null, deletedAt: string | null) =>
    db
      .insert(schema.comments)
      .values({ lessonId, userId, parentId, body: "Hi", deletedAt })
      .returning()
      .get().id;
  const questionId = comment(null, null);
  const replyId = comment(questionId, null);
  const deletedReplyId = comment(questionId, NOW.toISOString());
  return { questionId, replyId, deletedReplyId };
}

function studentDataLeft() {
  const count = (table: SQLiteTable) =>
    db.select({ n: sql<number>`count(*)` }).from(table).get()?.n ?? 0;
  return {
    lessonProgress: count(schema.lessonProgress),
    watchEvents: count(schema.videoWatchEvents),
    quizzes: count(schema.quizzes),
    quizQuestions: count(schema.quizQuestions),
    quizOptions: count(schema.quizOptions),
    quizAttempts: count(schema.quizAttempts),
    quizAnswers: count(schema.quizAnswers),
  };
}

function commentsById(ids: number[]) {
  return db
    .select({
      id: schema.comments.id,
      lessonId: schema.comments.lessonId,
      deletedAt: schema.comments.deletedAt,
    })
    .from(schema.comments)
    .where(inArray(schema.comments.id, ids))
    .orderBy(schema.comments.id)
    .all();
}

function moduleExists(moduleId: number) {
  return !!db
    .select()
    .from(schema.modules)
    .where(eq(schema.modules.id, moduleId))
    .get();
}

describe("deleting a lesson", () => {
  it("removes just that lesson", () => {
    const { lessonIds } = addModule("Basics", 2);

    const deleted = deleteLesson(db, NOW, { lessonId: lessonIds[0] });

    expect(deleted?.id).toBe(lessonIds[0]);
    expect(lessonsLeft()).toEqual([lessonIds[1]]);
  });

  it("deletes a lesson a Student has data on, and that data, but no other lesson's", () => {
    const { lessonIds } = addModule("Basics", 2);
    addStudentData(lessonIds[0]);
    addStudentData(lessonIds[1]);

    deleteLesson(db, NOW, { lessonId: lessonIds[0] });

    expect(lessonsLeft()).toEqual([lessonIds[1]]);
    expect(studentDataLeft()).toEqual({
      lessonProgress: 1,
      watchEvents: 1,
      quizzes: 1,
      quizQuestions: 1,
      quizOptions: 2,
      quizAttempts: 1,
      quizAnswers: 1,
    });
  });

  it("soft-deletes the lesson's comments and detaches them, keeping earlier deletions", () => {
    const { lessonIds } = addModule("Basics", 1);
    const { questionId, replyId, deletedReplyId } = addStudentData(
      lessonIds[0]
    );

    deleteLesson(db, LATER, { lessonId: lessonIds[0] });

    expect(commentsById([questionId, replyId, deletedReplyId])).toEqual([
      { id: questionId, lessonId: null, deletedAt: LATER.toISOString() },
      { id: replyId, lessonId: null, deletedAt: LATER.toISOString() },
      { id: deletedReplyId, lessonId: null, deletedAt: NOW.toISOString() },
    ]);
  });
});

describe("deleting a module", () => {
  it("removes the module and every lesson in it, and no others", () => {
    const basics = addModule("Basics", 2);
    const advanced = addModule("Advanced", 1);

    const deleted = deleteModule(db, NOW, { moduleId: basics.moduleId });

    expect(deleted?.id).toBe(basics.moduleId);
    expect(moduleExists(basics.moduleId)).toBe(false);
    expect(lessonsLeft()).toEqual(advanced.lessonIds);
  });

  it("deletes lessons a Student has data on, along with that data", () => {
    const basics = addModule("Basics", 2);
    addStudentData(basics.lessonIds[1]);

    deleteModule(db, NOW, { moduleId: basics.moduleId });

    expect(moduleExists(basics.moduleId)).toBe(false);
    expect(lessonsLeft()).toEqual([]);
    expect(studentDataLeft()).toEqual({
      lessonProgress: 0,
      watchEvents: 0,
      quizzes: 0,
      quizQuestions: 0,
      quizOptions: 0,
      quizAttempts: 0,
      quizAnswers: 0,
    });
  });
});
