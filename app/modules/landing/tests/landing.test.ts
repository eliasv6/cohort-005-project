import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, seedBaseData, type TestDb } from "~/test/setup";
import * as schema from "~/db/schema";
import { CourseStatus } from "~/db/schema";
import { markdown } from "~/lib/text";
import { createLanding } from "../index.server";

let db: TestDb;
let instructorId: number;
let categoryId: number;
let baseCourseId: number;

beforeEach(() => {
  db = createTestDb();
  const base = seedBaseData(db);
  instructorId = base.instructor.id;
  categoryId = base.category.id;
  baseCourseId = base.course.id;
});

// ─── Fixtures ───
// No module writes courses, modules or lessons yet, so rows go in directly.
// Kept in one place so a schema change touches only this block.

let slugCounter = 0;

function addCourse(
  title: string,
  {
    status = CourseStatus.Published,
    createdAt = "2026-01-01T00:00:00.000Z",
    inCategory = categoryId,
  } = {}
) {
  slugCounter += 1;
  return db
    .insert(schema.courses)
    .values({
      title,
      slug: `landing-course-${slugCounter}`,
      description: `${title} description`,
      salesCopy: markdown(title),
      instructorId,
      categoryId: inCategory,
      status,
      createdAt,
    })
    .returning()
    .get();
}

function addLessons(courseId: number, perModule: number[]) {
  perModule.forEach((lessonCount, moduleIndex) => {
    const mod = db
      .insert(schema.modules)
      .values({
        courseId,
        title: `Module ${moduleIndex}`,
        position: moduleIndex,
      })
      .returning()
      .get();
    for (let position = 0; position < lessonCount; position++) {
      db.insert(schema.lessons)
        .values({ moduleId: mod.id, title: `Lesson ${position}`, position })
        .run();
    }
  });
}

function addCategory(name: string) {
  return db
    .insert(schema.categories)
    .values({ name, slug: name.toLowerCase() })
    .returning()
    .get();
}

function setEveryCourseStatus(status: CourseStatus) {
  db.update(schema.courses).set({ status }).run();
}

function landingPage() {
  return createLanding(db).get();
}

// ─── Tests ───

describe("featuredCourses", () => {
  it("shows the newest published courses first, up to the limit", () => {
    addCourse("Oldest", { createdAt: "2020-01-01T00:00:00.000Z" });
    addCourse("Middle", { createdAt: "2030-01-01T00:00:00.000Z" });
    addCourse("Newest", { createdAt: "2031-01-01T00:00:00.000Z" });
    addCourse("Newer", { createdAt: "2030-06-01T00:00:00.000Z" });

    const titles = landingPage().featuredCourses.map((c) => c.title);

    expect(titles).toEqual(["Newest", "Newer", "Middle"]);
  });

  it("leaves out drafts and archived courses", () => {
    addCourse("Draft", {
      status: CourseStatus.Draft,
      createdAt: "2031-01-01T00:00:00.000Z",
    });
    addCourse("Archived", {
      status: CourseStatus.Archived,
      createdAt: "2031-01-01T00:00:00.000Z",
    });

    const titles = landingPage().featuredCourses.map((c) => c.title);

    expect(titles).toEqual(["Test Course"]);
  });

  it("carries what a course card shows", () => {
    const course = addCourse("Card", {
      createdAt: "2031-01-01T00:00:00.000Z",
    });

    expect(landingPage().featuredCourses[0]).toEqual({
      id: course.id,
      title: "Card",
      slug: course.slug,
      description: "Card description",
      coverImageUrl: null,
      instructorName: "Test Instructor",
      categoryName: "Programming",
      lessonCount: 0,
    });
  });

  it("counts lessons across every module of each course", () => {
    const bigger = addCourse("Bigger", {
      createdAt: "2031-01-01T00:00:00.000Z",
    });
    addLessons(bigger.id, [2, 3]);
    addLessons(baseCourseId, [1]);

    const counts = Object.fromEntries(
      landingPage().featuredCourses.map((c) => [c.title, c.lessonCount])
    );

    expect(counts).toEqual({ Bigger: 5, "Test Course": 1 });
  });

  it("is empty when nothing is published", () => {
    setEveryCourseStatus(CourseStatus.Draft);

    expect(landingPage().featuredCourses).toEqual([]);
  });
});

describe("topCategories", () => {
  it("ranks categories by published courses, then by name", () => {
    const design = addCategory("Design");
    const data = addCategory("Data");
    addCourse("Design 1", { inCategory: design.id });
    addCourse("Design 2", { inCategory: design.id });
    addCourse("Data 1", { inCategory: data.id });

    expect(landingPage().topCategories).toEqual([
      { name: "Design", slug: "design", courseCount: 2 },
      { name: "Data", slug: "data", courseCount: 1 },
      { name: "Programming", slug: "programming", courseCount: 1 },
    ]);
  });

  it("leaves out categories with only drafts or archived courses", () => {
    const empty = addCategory("Empty");
    addCourse("Draft", { inCategory: empty.id, status: CourseStatus.Draft });
    addCourse("Gone", { inCategory: empty.id, status: CourseStatus.Archived });

    expect(landingPage().topCategories.map((c) => c.name)).toEqual([
      "Programming",
    ]);
  });

  it("stops at the limit", () => {
    for (let i = 0; i < 6; i++) {
      addCourse(`Course ${i}`, { inCategory: addCategory(`Cat${i}`).id });
    }

    expect(landingPage().topCategories).toHaveLength(5);
  });
});

describe("totals", () => {
  it("counts published courses beyond the featured few", () => {
    for (let i = 0; i < 5; i++) addCourse(`Published ${i}`);
    addCourse("Draft", { status: CourseStatus.Draft });

    expect(landingPage().totalCourses).toBe(6);
  });

  it("counts only categories with a published course", () => {
    const design = addCategory("Design");
    addCourse("Design 1", { inCategory: design.id });
    addCourse("Design 2", { inCategory: design.id });
    const drafts = addCategory("Drafts");
    addCourse("Draft", { inCategory: drafts.id, status: CourseStatus.Draft });
    addCategory("Empty");

    expect(landingPage().totalCategories).toBe(2);
  });

  it("counts lessons in published courses only", () => {
    addLessons(baseCourseId, [2, 2]);
    const draft = addCourse("Draft", { status: CourseStatus.Draft });
    addLessons(draft.id, [10]);

    expect(landingPage().totalLessons).toBe(4);
  });

  it("is all zeros on an empty catalogue", () => {
    addLessons(baseCourseId, [2]);
    setEveryCourseStatus(CourseStatus.Archived);

    expect(landingPage()).toMatchObject({
      totalCourses: 0,
      totalCategories: 0,
      totalLessons: 0,
    });
  });
});
