import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import { rateCourse } from "./ratings.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date(2026, 9, 6, 12, 0, 0);
const LATER = new Date(2026, 9, 9, 8, 0, 0);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
});

describe("rating a course", () => {
  it("creates a rating at the injected time", () => {
    const rating = rateCourse(db, NOW, {
      userId: base.user.id,
      courseId: base.course.id,
      rating: 4,
    });

    expect(rating).toMatchObject({
      rating: 4,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
  });

  it("changes the Student's existing rating rather than adding another", () => {
    const first = rateCourse(db, NOW, {
      userId: base.user.id,
      courseId: base.course.id,
      rating: 4,
    });

    const changed = rateCourse(db, LATER, {
      userId: base.user.id,
      courseId: base.course.id,
      rating: 2,
    });

    expect(changed).toMatchObject({
      id: first.id,
      rating: 2,
      createdAt: NOW.toISOString(),
      updatedAt: LATER.toISOString(),
    });
  });

  it("refuses a rating that is not a whole number of stars from 1 to 5", () => {
    for (const rating of [0, 6, 3.5]) {
      expect(() =>
        rateCourse(db, NOW, {
          userId: base.user.id,
          courseId: base.course.id,
          rating,
        })
      ).toThrow("Rating must be a whole number between 1 and 5");
    }
  });

  it("refuses a course that does not exist", () => {
    expect(() =>
      rateCourse(db, NOW, { userId: base.user.id, courseId: 9999, rating: 3 })
    ).toThrow("Course not found");
  });
});
