import { db } from "~/db";
import { getLandingPage, type Db } from "./lib/landing";

export type { FeaturedCourse, LandingPage, TopCategory } from "./lib/landing";
export { FEATURED_COURSE_LIMIT, TOP_CATEGORY_LIMIT } from "./lib/landing";

/**
 * The landing page (`/`) bound to a database. The app uses `landing`, which
 * reads the app database; tests build their own against a test database.
 */
export function createLanding(database: Db) {
  return {
    /**
     * The newest published courses with their lesson counts, the categories
     * with the most published courses, and the catalogue totals shown on the
     * landing page. Drafts and archived courses never appear and never
     * count.
     */
    get() {
      return getLandingPage(database);
    },
  };
}

// Pure so a route importing this only for its loader doesn't pull the
// database into the client bundle (see `~/db`).
export const landing = /* @__PURE__ */ createLanding(db);
