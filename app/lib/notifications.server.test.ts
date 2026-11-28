import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { editComment, postComment } from "./comments.server";
import {
  createFakeKnock,
  drainOutbox,
  loadKnockConfig,
  type FakeKnock,
} from "./notifications.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const LATER = new Date("2026-12-01T12:00:05.000Z");

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let lessonId: number;
let knock: FakeKnock;

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();

  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();
  lessonId = db
    .insert(schema.lessons)
    .values({ moduleId: module.id, title: "Joins 101", position: 1 })
    .returning()
    .get().id;
});

function askQuestion(authorId: number, at = NOW) {
  return postComment(db, at, {
    authorId,
    lessonId,
    parentId: null,
    body: "How does this work?",
  });
}

describe("new-question (type 10)", () => {
  it("sends a Student's Question to the course's Instructor, identified inline", async () => {
    const question = askQuestion(base.user.id);

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([
      {
        workflow: "new-question",
        recipients: [
          {
            id: String(base.instructor.id),
            name: "Test Instructor",
            email: "instructor@example.com",
          },
        ],
        actor: { id: String(base.user.id), name: "Test User" },
        data: {
          occurred_at: NOW.toISOString(),
          url: "/instructor/questions",
          course_id: String(base.course.id),
          course_title: "Test Course",
          lesson_id: String(lessonId),
          lesson_title: "Joins 101",
          question_id: String(question.id),
        },
        cancellationKey: null,
        idempotencyKey: expect.stringMatching(/^outbox-\d+$/),
      },
    ]);
  });

  it("sends nothing when the Instructor asks the Question", async () => {
    askQuestion(base.instructor.id);

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([]);
  });

  it("sends nothing when a Question is edited", async () => {
    const question = askQuestion(base.user.id);
    await drainOutbox(db, LATER, knock);

    editComment(db, LATER, {
      commentId: question.id,
      authorId: base.user.id,
      body: "How does this work, exactly?",
    });
    await drainOutbox(db, LATER, knock);

    expect(knock.triggers.map((trigger) => trigger.workflow)).toEqual([
      "new-question",
    ]);
  });

  it("sends nothing for Questions posted before launch", async () => {
    db.insert(schema.comments)
      .values({
        userId: base.user.id,
        lessonId,
        parentId: null,
        body: "Asked before launch",
        createdAt: NOW.toISOString(),
      })
      .run();

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([]);
  });

  it("sends nothing when the Question's transaction rolls back", async () => {
    expect(() =>
      db.transaction((tx) => {
        postComment(tx, NOW, {
          authorId: base.user.id,
          lessonId,
          parentId: null,
          body: "How does this work?",
        });
        throw new Error("something later in the transaction failed");
      })
    ).toThrow("something later in the transaction failed");

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([]);
  });
});

describe("delivery", () => {
  it("keeps the Question when Knock fails, and retries it 30 s later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    knock.failNext("trigger");

    const question = askQuestion(base.user.id);
    await drainOutbox(db, LATER, knock);
    expect(knock.triggers).toEqual([]);

    await drainOutbox(db, new Date(LATER.getTime() + 29_000), knock);
    expect(knock.triggers).toEqual([]);

    await drainOutbox(db, new Date(LATER.getTime() + 30_000), knock);
    expect(knock.triggers).toEqual([
      expect.objectContaining({
        workflow: "new-question",
        data: expect.objectContaining({
          question_id: String(question.id),
          occurred_at: NOW.toISOString(),
        }),
      }),
    ]);
  });

  it("sends each row once, under the key outbox-<rowId>", async () => {
    askQuestion(base.user.id);
    askQuestion(base.user.id);

    await drainOutbox(db, LATER, knock);
    await drainOutbox(db, LATER, knock);

    const keys = knock.triggers.map((trigger) => trigger.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^outbox-\d+$/);
  });
});

describe("the strict Knock fake", () => {
  const valid = {
    workflow: "new-question" as const,
    recipients: [{ id: "2", name: "Test Instructor" }],
    actor: { id: "1", name: "Test User" },
    data: {
      occurred_at: NOW.toISOString(),
      url: "/instructor/questions",
      course_id: "1",
      course_title: "Test Course",
      lesson_id: "1",
      lesson_title: "Joins 101",
      question_id: "1",
    },
    cancellationKey: null,
    idempotencyKey: "outbox-1",
  };

  it("rejects a trigger whose payload fails its type's schema", async () => {
    await expect(
      knock.trigger({ ...valid, data: { ...valid.data, question_id: 1 } })
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      knock.trigger({ ...valid, data: { ...valid.data, extra: "x" } })
    ).rejects.toMatchObject({ status: 422 });

    expect(knock.triggers).toEqual([]);
    expect(knock.rejected).toHaveLength(2);
  });

  it("rejects a Discussion trigger with no actor", async () => {
    await expect(
      knock.trigger({ ...valid, actor: null })
    ).rejects.toMatchObject({ status: 422 });
  });

  it("replays a repeated idempotency key instead of recording it twice", async () => {
    const first = await knock.trigger(valid);
    const second = await knock.trigger(valid);

    expect(second).toEqual(first);
    expect(knock.triggers).toHaveLength(1);
  });
});

describe("Knock keys", () => {
  const keys = {
    KNOCK_API_KEY: "sk_test",
    KNOCK_PUBLIC_API_KEY: "pk_test",
    KNOCK_SIGNING_KEY: "LS0tLS1CRUdJTi",
    KNOCK_FEED_CHANNEL_ID: "channel",
  };
  const config = {
    secretKey: "sk_test",
    publicKey: "pk_test",
    signingKey: "LS0tLS1CRUdJTi",
    feedChannelId: "channel",
  };

  function dotEnv(content: string) {
    const path = join(mkdtempSync(join(tmpdir(), "knock-env-")), ".env");
    writeFileSync(path, content);
    return path;
  }
  const keysAsDotEnv = Object.entries(keys)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  it("has no config without keys, so the module runs on the fake", () => {
    expect(loadKnockConfig({}, dotEnv(""))).toBeNull();
  });

  it("reads the keys from the environment", () => {
    expect(loadKnockConfig({ ...keys }, dotEnv(""))).toEqual(config);
  });

  it("reads the keys from .env outside production", () => {
    expect(
      loadKnockConfig({ NODE_ENV: "development" }, dotEnv(keysAsDotEnv))
    ).toEqual(config);
  });

  it("ignores .env in production", () => {
    expect(
      loadKnockConfig({ NODE_ENV: "production" }, dotEnv(keysAsDotEnv))
    ).toBeNull();
  });

  it("treats a partial set of keys as unconfigured", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      loadKnockConfig({ KNOCK_API_KEY: "sk_test" }, dotEnv(""))
    ).toBeNull();
  });
});
