import { count, countDistinct, desc, eq, inArray } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "~/db/schema";
import { CourseStatus } from "~/db/schema";

export type Db = BetterSQLite3Database<typeof schema>;

export const FEATURED_COURSE_LIMIT = 3;
export const TOP_CATEGORY_LIMIT = 5;

export type FeaturedCourse = {
  id: number;
  title: string;
  slug: string;
  description: string;
  coverImageUrl: string | null;
  instructorName: string;
  categoryName: string;
  lessonCount: number;
};

export type TopCategory = {
  name: string;
  slug: string;
  courseCount: number;
};

export type LandingPage = {
  featuredCourses: FeaturedCourse[];
  topCategories: TopCategory[];
  totalCourses: number;
  totalCategories: number;
  totalLessons: number;
};

const { courses, categories, users, modules, lessons } = schema;

// Drafts and archived courses never appear on the landing page and never count.
const isPublished = eq(courses.status, CourseStatus.Published);

function getFeaturedCourses(db: Db): FeaturedCourse[] {
  const rows = db
    .select({
      id: courses.id,
      title: courses.title,
      slug: courses.slug,
      description: courses.description,
      coverImageUrl: courses.coverImageUrl,
      instructorName: users.name,
      categoryName: categories.name,
    })
    .from(courses)
    .innerJoin(users, eq(courses.instructorId, users.id))
    .innerJoin(categories, eq(courses.categoryId, categories.id))
    .where(isPublished)
    .orderBy(desc(courses.createdAt), desc(courses.id))
    .limit(FEATURED_COURSE_LIMIT)
    .all();

  const lessonCounts = new Map(
    db
      .select({ courseId: modules.courseId, lessonCount: count(lessons.id) })
      .from(modules)
      .innerJoin(lessons, eq(lessons.moduleId, modules.id))
      .where(
        inArray(
          modules.courseId,
          rows.map((row) => row.id)
        )
      )
      .groupBy(modules.courseId)
      .all()
      .map((row) => [row.courseId, row.lessonCount])
  );

  return rows.map((row) => ({
    ...row,
    lessonCount: lessonCounts.get(row.id) ?? 0,
  }));
}

function getTopCategories(db: Db): TopCategory[] {
  const courseCount = count(courses.id);
  return db
    .select({ name: categories.name, slug: categories.slug, courseCount })
    .from(categories)
    .innerJoin(courses, eq(courses.categoryId, categories.id))
    .where(isPublished)
    .groupBy(categories.id)
    .orderBy(desc(courseCount), categories.name)
    .limit(TOP_CATEGORY_LIMIT)
    .all();
}

function countPublishedCourses(db: Db) {
  return db.select({ value: count() }).from(courses).where(isPublished).all()[0]
    .value;
}

// Only categories a visitor could browse, so the total agrees with the
// category list beside it.
function countBrowsableCategories(db: Db) {
  return db
    .select({ value: countDistinct(courses.categoryId) })
    .from(courses)
    .where(isPublished)
    .all()[0].value;
}

function countPublishedLessons(db: Db) {
  return db
    .select({ value: count(lessons.id) })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .innerJoin(courses, eq(modules.courseId, courses.id))
    .where(isPublished)
    .all()[0].value;
}

export function getLandingPage(db: Db): LandingPage {
  return {
    featuredCourses: getFeaturedCourses(db),
    topCategories: getTopCategories(db),
    totalCourses: countPublishedCourses(db),
    totalCategories: countBrowsableCategories(db),
    totalLessons: countPublishedLessons(db),
  };
}
