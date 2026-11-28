import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { deleteLesson, deleteModule } from "./curriculum.server";
import { completeLesson } from "./lesson-progress.server";
import {
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "./notifications.server";

// Halfway (type 7) and Course completed (type 9): what reaches Knock when a
// Student's Progress first reaches 50% and 100%, by completing lessons or by
// an Instructor deleting lessons.

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const LATER = new Date("2026-12-01T13:00:00.000Z");
const DRAIN = new Date("2026-12-02T00:00:00.000Z");

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
});

let nextModulePosition = 1;

function addModule(title: string, lessonTitles: string[]) {
  const module = db
    .insert(schema.modules)
    .values({
      courseId: base.course.id,
      title,
      position: nextModulePosition++,
    })
    .returning()
    .get();
  const lessonIds = lessonTitles.map(
    (lessonTitle, i) =>
      db
        .insert(schema.lessons)
        .values({ moduleId: module.id, title: lessonTitle, position: i + 1 })
        .returning()
        .get().id
  );
  return { moduleId: module.id, lessonIds };
}

function addStudent(name: string) {
  return db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase()}@example.com`,
      role: schema.UserRole.Student,
    })
    .returning()
    .get();
}

function enroll(userId: number) {
  return db
    .insert(schema.enrollments)
    .values({ userId, courseId: base.course.id, enrolledAt: NOW.toISOString() })
    .returning()
    .get();
}

function complete(userId: number, lessonIds: number[], at = NOW) {
  for (const lessonId of lessonIds) completeLesson(db, at, { userId, lessonId });
}

function getEnrollment(id: number) {
  return db
    .select()
    .from(schema.enrollments)
    .where(eq(schema.enrollments.id, id))
    .get();
}

/** The Your progress triggers (a Completion also bumps Course Activity). */
async function sent() {
  await drainOutbox(db, DRAIN, knock);
  expect(knock.rejected).toEqual([]);
  return knock.triggers.filter(
    ({ workflow }) => workflow === "halfway" || workflow === "course-completed"
  );
}

const student = () => ({
  id: String(base.user.id),
  name: "Test User",
  email: "test@example.com",
});

describe("halfway (type 7)", () => {
  it("is sent when Progress first reaches 50%, linking to the next incomplete lesson", async () => {
    const { lessonIds } = addModule("Basics", [
      "Intro",
      "Select",
      "Joins 101",
      "Wrap-up",
    ]);
    const enrollment = enroll(base.user.id);

    complete(base.user.id, [lessonIds[0]]);
    complete(base.user.id, [lessonIds[1]], LATER);

    expect(await sent()).toEqual([
      {
        workflow: "halfway",
        recipients: [student()],
        actor: null,
        data: {
          occurred_at: LATER.toISOString(),
          url: `/courses/test-course/lessons/${lessonIds[2]}`,
          course_id: String(base.course.id),
          course_title: "Test Course",
          enrollment_id: String(enrollment.id),
          lesson_title: "Joins 101",
        },
        cancellationKey: null,
        idempotencyKey: expect.any(String),
      },
    ]);
    expect(getEnrollment(enrollment.id)?.halfwayAt).toBe(LATER.toISOString());
  });

  it("links to the first incomplete lesson in course order, across modules", async () => {
    const basics = addModule("Basics", ["Intro", "Select"]);
    const advanced = addModule("Advanced", ["Joins 101", "Wrap-up"]);
    enroll(base.user.id);

    complete(base.user.id, [basics.lessonIds[1], advanced.lessonIds[1]]);

    const [halfway] = await sent();
    expect(halfway.data).toMatchObject({
      url: `/courses/test-course/lessons/${basics.lessonIds[0]}`,
      lesson_title: "Intro",
    });
  });

  it("is not sent below 50%", async () => {
    const { lessonIds } = addModule("Basics", ["Intro", "Select", "Joins 101"]);
    enroll(base.user.id);

    complete(base.user.id, [lessonIds[0]]);

    expect(await sent()).toEqual([]);
  });

  it("is sent at most once, even after lessons are added and Progress climbs back to 50%", async () => {
    const basics = addModule("Basics", ["Intro", "Select"]);
    enroll(base.user.id);
    complete(base.user.id, [basics.lessonIds[0]]);
    addModule("Advanced", ["Joins 101", "Indexes"]);

    // 1 of 4 is under 50% again; 2 of 4 reaches it a second time.
    complete(base.user.id, [basics.lessonIds[1]], LATER);

    const workflows = (await sent()).map((trigger) => trigger.workflow);
    expect(workflows).toEqual(["halfway"]);
  });

  it("does not repeat when the same lesson is completed again", async () => {
    const { lessonIds } = addModule("Basics", ["Intro", "Select", "Joins 101"]);
    enroll(base.user.id);
    complete(base.user.id, [lessonIds[0], lessonIds[1]]);

    complete(base.user.id, [lessonIds[1]], LATER);

    const workflows = (await sent()).map((trigger) => trigger.workflow);
    expect(workflows).toEqual(["halfway"]);
  });

  it("is not sent to someone with no Enrollment on the course", async () => {
    const { lessonIds } = addModule("Basics", ["Intro", "Select"]);

    complete(base.instructor.id, lessonIds);

    expect(await sent()).toEqual([]);
  });
});

describe("course-completed (type 9)", () => {
  it("is sent and stamps Completed when Progress first reaches 100%, linking to the course page with the rating open", async () => {
    const { lessonIds } = addModule("Basics", ["Intro", "Select"]);
    const enrollment = enroll(base.user.id);
    complete(base.user.id, [lessonIds[0]]);

    complete(base.user.id, [lessonIds[1]], LATER);

    const triggers = await sent();
    expect(triggers.map((trigger) => trigger.workflow)).toEqual([
      "halfway",
      "course-completed",
    ]);
    expect(triggers[1]).toEqual({
      workflow: "course-completed",
      recipients: [student()],
      actor: null,
      data: {
        occurred_at: LATER.toISOString(),
        url: "/courses/test-course#rate",
        course_id: String(base.course.id),
        course_title: "Test Course",
        enrollment_id: String(enrollment.id),
        lesson_title: "Select",
      },
      cancellationKey: null,
      idempotencyKey: expect.any(String),
    });
    expect(getEnrollment(enrollment.id)?.completedAt).toBe(
      LATER.toISOString()
    );
  });

  it("sends only course-completed when one completion goes straight past 50% to 100%", async () => {
    const { lessonIds } = addModule("Basics", ["Only lesson"]);
    const enrollment = enroll(base.user.id);

    complete(base.user.id, lessonIds);

    const workflows = (await sent()).map((trigger) => trigger.workflow);
    expect(workflows).toEqual(["course-completed"]);
    // Halfway is used up too, so it can't arrive after lessons are added.
    expect(getEnrollment(enrollment.id)?.halfwayAt).toBe(NOW.toISOString());
  });

  it("stays Completed after lessons are added, and is not sent again", async () => {
    const basics = addModule("Basics", ["Intro"]);
    const enrollment = enroll(base.user.id);
    complete(base.user.id, basics.lessonIds);
    const advanced = addModule("Advanced", ["Joins 101", "Indexes"]);

    complete(base.user.id, advanced.lessonIds, LATER);

    const workflows = (await sent()).map((trigger) => trigger.workflow);
    expect(workflows).toEqual(["course-completed"]);
    expect(getEnrollment(enrollment.id)?.completedAt).toBe(NOW.toISOString());
  });
});

describe("deleting lessons re-checks Progress", () => {
  it("completes a Student's Enrollment when their last incomplete lesson is deleted", async () => {
    const { lessonIds } = addModule("Basics", ["Intro", "Select", "Joins 101"]);
    const enrollment = enroll(base.user.id);
    complete(base.user.id, [lessonIds[0], lessonIds[1]]);

    deleteLesson(db, LATER, { lessonId: lessonIds[2] });

    const triggers = await sent();
    expect(triggers.map((trigger) => trigger.workflow)).toEqual([
      "halfway",
      "course-completed",
    ]);
    expect(triggers[1].data).toEqual({
      occurred_at: LATER.toISOString(),
      url: "/courses/test-course#rate",
      course_id: String(base.course.id),
      course_title: "Test Course",
      enrollment_id: String(enrollment.id),
      lesson_title: "Select",
    });
    expect(getEnrollment(enrollment.id)?.completedAt).toBe(
      LATER.toISOString()
    );
  });

  it("sends halfway when deleting lessons lifts Progress to 50%", async () => {
    const { lessonIds } = addModule("Basics", [
      "Intro",
      "Select",
      "Joins 101",
      "Wrap-up",
    ]);
    enroll(base.user.id);
    complete(base.user.id, [lessonIds[0]]);

    deleteLesson(db, LATER, { lessonId: lessonIds[1] });
    deleteLesson(db, LATER, { lessonId: lessonIds[2] });

    const triggers = await sent();
    expect(triggers.map((trigger) => trigger.workflow)).toEqual(["halfway"]);
    expect(triggers[0].data).toMatchObject({
      url: `/courses/test-course/lessons/${lessonIds[3]}`,
      lesson_title: "Wrap-up",
    });
  });

  it("re-checks every Enrollment on the course when a module is deleted", async () => {
    const basics = addModule("Basics", ["Intro", "Select"]);
    const extras = addModule("Extras", ["Bonus 1", "Bonus 2"]);
    const other = addStudent("Ana");
    const ours = enroll(base.user.id);
    const theirs = enroll(other.id);
    complete(base.user.id, basics.lessonIds);
    complete(other.id, [basics.lessonIds[0]]);

    deleteModule(db, LATER, { moduleId: extras.moduleId });

    const triggers = await sent();
    const byWorkflow = triggers.map((trigger) => [
      trigger.workflow,
      trigger.recipients.map((recipient) => recipient.name),
      trigger.data.enrollment_id,
    ]);
    // Before: ours 2 of 4 (halfway), theirs 1 of 4. After: 2 of 2 and 1 of 2.
    expect(byWorkflow).toEqual([
      ["halfway", ["Test User"], String(ours.id)],
      ["course-completed", ["Test User"], String(ours.id)],
      ["halfway", ["Ana"], String(theirs.id)],
    ]);
  });

  it("does nothing for an Enrollment already past both marks", async () => {
    const { lessonIds } = addModule("Basics", ["Intro", "Select", "Joins 101"]);
    enroll(base.user.id);
    complete(base.user.id, lessonIds);

    deleteLesson(db, LATER, { lessonId: lessonIds[0] });

    const workflows = (await sent()).map((trigger) => trigger.workflow);
    expect(workflows).toEqual(["halfway", "course-completed"]);
  });

  it("never completes an Enrollment on a course left with no lessons", async () => {
    const { moduleId } = addModule("Basics", ["Intro", "Select"]);
    const enrollment = enroll(base.user.id);

    deleteModule(db, LATER, { moduleId });

    expect(await sent()).toEqual([]);
    expect(getEnrollment(enrollment.id)?.completedAt).toBeNull();
  });
});
