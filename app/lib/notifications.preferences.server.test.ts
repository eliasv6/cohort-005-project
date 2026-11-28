import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { postComment } from "./comments.server";
import { declineRefundRequest, raiseRefundRequest } from "./refunds.server";
import {
  createFakeKnock,
  drainOutbox,
  getNotificationPreferences,
  KnockApiError,
  updateNotificationPreferences,
  type FakeKnock,
} from "./notifications.server";

// GET and PUT /api/notifications/preferences, through the notifications module.

type TestDb = ReturnType<typeof createTestDb>;

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let knock: FakeKnock;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
});

async function read(userId: number | null) {
  const response = await getNotificationPreferences(db, userId, knock);
  return { status: response.status, body: await response.json() };
}

async function update(userId: number, body: unknown) {
  const response = await updateNotificationPreferences(db, userId, body, knock);
  return { status: response.status, body: await response.json() };
}

function mute(category: string, muted = true) {
  return { kind: "category", category, muted };
}

/** A user Knock already knows, from an earlier trigger or the dashboard. */
function knownToKnock(userId: number) {
  knock.seedPreferences(String(userId), {});
}

function makeAdmin() {
  return db
    .insert(schema.users)
    .values({
      name: "Platform Admin",
      email: "admin@example.com",
      role: schema.UserRole.Admin,
    })
    .returning()
    .get();
}

const US_ONLY = [
  {
    variable: "recipient.country_code",
    operator: "equal_to" as const,
    argument: "US",
  },
];

describe("reading category mutes", () => {
  it("shows a Student Discussion, Your progress and New material, all on by default", async () => {
    expect(await read(base.user.id)).toEqual({
      status: 200,
      body: {
        categories: [
          { category: "discussion", muted: false },
          { category: "motivation", muted: false },
          { category: "courses", muted: false },
        ],
        courses: [],
      },
    });
  });

  it("shows an Instructor Questions & Replies and Course Activity", async () => {
    expect(await read(base.instructor.id)).toEqual({
      status: 200,
      body: {
        categories: [
          { category: "discussion", muted: false },
          { category: "course-activity", muted: false },
        ],
        courses: [],
      },
    });
  });

  it("reads a category muted for the in-app feed as muted, and other channel types as on", async () => {
    knock.seedPreferences(String(base.user.id), {
      discussion: { channel_types: { in_app_feed: false } },
      motivation: { channel_types: { email: false } },
      courses: true,
    });

    expect((await read(base.user.id)).body.categories).toEqual([
      { category: "discussion", muted: true },
      { category: "motivation", muted: false },
      { category: "courses", muted: false },
    ]);
  });

  it("reads a category set to plain false (from the dashboard) as muted", async () => {
    knock.seedPreferences(String(base.user.id), { motivation: false });

    expect((await read(base.user.id)).body.categories).toContainEqual({
      category: "motivation",
      muted: true,
    });
  });

  it("answers 502 when Knock fails, so the card can offer Retry", async () => {
    knock.failNext("getCategoryPreferences");

    await expect(read(base.user.id)).rejects.toMatchObject({
      init: { status: 502 },
    });
  });
});

describe("who can read and write mutes", () => {
  it("throws a 401 without a session user, configured or not", async () => {
    for (const transport of [knock, null]) {
      await expect(
        getNotificationPreferences(db, null, transport)
      ).rejects.toMatchObject({ init: { status: 401 } });
      await expect(
        updateNotificationPreferences(db, null, mute("discussion"), transport)
      ).rejects.toMatchObject({ init: { status: 401 } });
    }
  });

  it("returns 204 when Knock is not configured", async () => {
    const got = await getNotificationPreferences(db, base.user.id, null);
    const put = await updateNotificationPreferences(
      db,
      base.user.id,
      mute("discussion"),
      null
    );

    for (const response of [got, put]) {
      expect(response.status).toBe(204);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
  });

  it("gives a Platform Admin no preferences", async () => {
    const admin = makeAdmin();

    await expect(read(admin.id)).rejects.toMatchObject({
      init: { status: 403 },
    });
    await expect(update(admin.id, mute("discussion"))).rejects.toMatchObject({
      init: { status: 403 },
    });
    expect(knock.preferenceWrites).toEqual([]);
  });

  it("refuses a category the role can't mute, and writes nothing", async () => {
    knownToKnock(base.user.id);
    knownToKnock(base.instructor.id);

    for (const [userId, category] of [
      [base.user.id, "course-activity"],
      [base.instructor.id, "motivation"],
      [base.instructor.id, "courses"],
    ] as const) {
      await expect(update(userId, mute(category))).rejects.toMatchObject({
        init: { status: 400 },
      });
    }
    expect(knock.preferenceWrites).toEqual([]);
  });

  it("refuses a body that isn't a preference update", async () => {
    knownToKnock(base.user.id);

    for (const body of [
      null,
      {},
      { kind: "category", category: "discussion" },
      { kind: "category", category: "refunds", muted: true },
      { kind: "category", category: "discussion", muted: "yes" },
      { kind: "everything", muted: true },
    ]) {
      await expect(update(base.user.id, body)).rejects.toMatchObject({
        init: { status: 400 },
      });
    }
    expect(knock.preferenceWrites).toEqual([]);
  });
});

describe("muting and unmuting a category", () => {
  it("mutes by writing in_app_feed false on the category, never plain false", async () => {
    knownToKnock(base.user.id);

    const result = await update(base.user.id, mute("discussion"));

    expect(knock.preferenceWrites).toEqual([
      {
        userId: String(base.user.id),
        categories: { discussion: { channel_types: { in_app_feed: false } } },
      },
    ]);
    expect(result).toEqual({
      status: 200,
      body: {
        categories: [
          { category: "discussion", muted: true },
          { category: "motivation", muted: false },
          { category: "courses", muted: false },
        ],
        courses: [],
      },
    });
  });

  it("unmutes by writing in_app_feed true", async () => {
    knownToKnock(base.user.id);
    await update(base.user.id, mute("motivation"));

    await update(base.user.id, mute("motivation", false));

    expect(knock.preferenceWrites.at(-1)).toEqual({
      userId: String(base.user.id),
      categories: { motivation: { channel_types: { in_app_feed: true } } },
    });
    expect((await read(base.user.id)).body.categories).toContainEqual({
      category: "motivation",
      muted: false,
    });
  });

  it("unmutes a plain-false category with in_app_feed true", async () => {
    knock.seedPreferences(String(base.user.id), { motivation: false });

    await update(base.user.id, mute("motivation", false));

    expect(knock.preferenceWrites).toEqual([
      {
        userId: String(base.user.id),
        categories: { motivation: { channel_types: { in_app_feed: true } } },
      },
    ]);
  });

  it("keeps every other category when it writes one", async () => {
    knownToKnock(base.user.id);
    await update(base.user.id, mute("discussion"));

    await update(base.user.id, mute("courses"));

    expect(knock.preferenceWrites.at(-1)?.categories).toEqual({
      discussion: { channel_types: { in_app_feed: false } },
      courses: { channel_types: { in_app_feed: false } },
    });
    expect((await read(base.user.id)).body.categories).toEqual([
      { category: "discussion", muted: true },
      { category: "motivation", muted: false },
      { category: "courses", muted: true },
    ]);
  });

  it("keeps categories Cadence doesn't show, and the category's other settings", async () => {
    knock.seedPreferences(String(base.user.id), {
      discussion: { channel_types: { email: false }, conditions: US_ONLY },
      marketing: false,
    });

    await update(base.user.id, mute("discussion"));

    expect(knock.preferenceWrites).toEqual([
      {
        userId: String(base.user.id),
        categories: {
          discussion: {
            channel_types: { email: false, in_app_feed: false },
            conditions: US_ONLY,
          },
          marketing: false,
        },
      },
    ]);
  });

  it("keeps both of two mutes sent at once", async () => {
    knownToKnock(base.user.id);

    await Promise.all([
      update(base.user.id, mute("discussion")),
      update(base.user.id, mute("motivation")),
    ]);

    expect((await read(base.user.id)).body.categories).toEqual([
      { category: "discussion", muted: true },
      { category: "motivation", muted: true },
      { category: "courses", muted: false },
    ]);
  });

  it("identifies a user Knock has never seen before writing", async () => {
    await update(base.instructor.id, mute("course-activity"));

    expect(knock.identifies).toEqual([
      {
        id: String(base.instructor.id),
        name: "Test Instructor",
        email: "instructor@example.com",
      },
    ]);
    expect(knock.preferenceWrites).toEqual([
      {
        userId: String(base.instructor.id),
        categories: {
          "course-activity": { channel_types: { in_app_feed: false } },
        },
      },
    ]);
  });

  it("answers 502 when the write fails, and stores nothing", async () => {
    knownToKnock(base.user.id);
    knock.failNext(
      "setCategoryPreferences",
      new KnockApiError("Knock is down", { status: 500 })
    );

    await expect(update(base.user.id, mute("discussion"))).rejects.toMatchObject(
      { init: { status: 502 } }
    );
    expect((await read(base.user.id)).body.categories).toContainEqual({
      category: "discussion",
      muted: false,
    });
  });

  it("carries on after a failed write, so the next one isn't stuck behind it", async () => {
    knownToKnock(base.user.id);
    knock.failNext("setCategoryPreferences");

    const results = await Promise.allSettled([
      update(base.user.id, mute("discussion")),
      update(base.user.id, mute("motivation")),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      "rejected",
      "fulfilled",
    ]);
    expect(knock.preferenceWrites).toEqual([
      {
        userId: String(base.user.id),
        categories: { motivation: { channel_types: { in_app_feed: false } } },
      },
    ]);
  });
});

describe("what a category Mute silences", () => {
  const NOW = new Date("2026-12-01T12:00:00.000Z");
  const LATER = new Date("2026-12-02T09:30:05.000Z");

  function enrollStudent() {
    db.insert(schema.enrollments)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        enrolledAt: NOW.toISOString(),
      })
      .run();
  }

  function answerAQuestionFromTheStudent() {
    const module = db
      .insert(schema.modules)
      .values({ courseId: base.course.id, title: "Basics", position: 1 })
      .returning()
      .get();
    const lesson = db
      .insert(schema.lessons)
      .values({ moduleId: module.id, title: "Joins 101", position: 1 })
      .returning()
      .get();
    const question = postComment(db, NOW, {
      authorId: base.user.id,
      lessonId: lesson.id,
      parentId: null,
      body: "How does this work?",
    });
    postComment(db, NOW, {
      authorId: base.instructor.id,
      lessonId: lesson.id,
      parentId: question.id,
      body: "Like this.",
    });
  }

  function declineARefundForTheStudent() {
    const admin = makeAdmin();
    const purchase = db
      .insert(schema.purchases)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        amountPaid: 7900,
        createdAt: NOW.toISOString(),
      })
      .returning()
      .get();
    const raised = raiseRefundRequest(
      db,
      purchase.id,
      base.user.id,
      "Not for me.",
      NOW
    );
    if (!raised.ok) throw new Error(raised.error);
    const declined = declineRefundRequest(
      db,
      raised.refundRequestId,
      admin.id,
      "Past half way.",
      LATER
    );
    if (!declined.ok) throw new Error(declined.error);
  }

  it("leaves a muted category's Notifications out of the Inbox, though Cadence still sends them", async () => {
    enrollStudent();
    knownToKnock(base.user.id);
    await update(base.user.id, mute("discussion"));

    answerAQuestionFromTheStudent();
    await drainOutbox(db, LATER, knock);

    expect(knock.triggers.map((trigger) => trigger.workflow)).toContain(
      "question-answered"
    );
    expect(knock.feed(String(base.user.id))).toEqual([]);
  });

  it("delivers again after unmuting", async () => {
    enrollStudent();
    knownToKnock(base.user.id);
    await update(base.user.id, mute("discussion"));
    await update(base.user.id, mute("discussion", false));

    answerAQuestionFromTheStudent();
    await drainOutbox(db, LATER, knock);

    expect(
      knock.feed(String(base.user.id)).map((message) => message.workflow)
    ).toEqual(["question-answered"]);
  });

  it("still delivers Refund decided to a buyer who muted New material", async () => {
    enrollStudent();
    knownToKnock(base.user.id);
    await update(base.user.id, mute("courses"));

    declineARefundForTheStudent();
    await drainOutbox(db, LATER, knock);

    expect(
      knock.feed(String(base.user.id)).map((message) => message.workflow)
    ).toEqual(["refund-request-decided"]);
  });
});
