import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { LessonProgressStatus } from "~/db/schema";
import { deleteLesson, deleteModule } from "./curriculum.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date(2026, 9, 6, 12, 0, 0);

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

  it("leaves the module whole when one of its lessons cannot be deleted", () => {
    const basics = addModule("Basics", 2);
    // A lesson a Student has Progress on is still referenced, so the database
    // refuses to delete it.
    db.insert(schema.lessonProgress)
      .values({
        userId: base.user.id,
        lessonId: basics.lessonIds[1],
        status: LessonProgressStatus.Completed,
        completedAt: NOW.toISOString(),
      })
      .run();

    expect(() =>
      deleteModule(db, NOW, { moduleId: basics.moduleId })
    ).toThrow();
    expect(moduleExists(basics.moduleId)).toBe(true);
    expect(lessonsLeft()).toEqual(basics.lessonIds);
  });
});
