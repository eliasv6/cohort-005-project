import { describe, expect, it } from "vitest";
import {
  createFakeKnock,
  KnockApiError,
  markTabRead,
  notificationCatalogue,
} from "./notifications.server";
import {
  categoriesForTab,
  inboxFilters,
  type InboxTab,
  workflowsForTab,
} from "./notifications/catalogue";

// POST /api/notifications/read-all { tab, before }, through the notifications
// module: what reaches Knock's channel bulk read, for the session user.

const BEFORE = "2026-11-28T12:00:00.123456Z";
const CUTOFF = "2026-11-28T12:00:01.000Z";

async function readTab(tab: string, before = BEFORE) {
  const knock = createFakeKnock();
  const response = await markTabRead(7, knock, { tab, before });
  return { knock, response };
}

describe("markTabRead: which Notifications a tab covers", () => {
  it("reads the session user's Unread Notifications in the tab, up to the cutoff", async () => {
    const { knock, response } = await readTab("discussion");

    expect(response.status).toBe(202);
    expect(knock.bulkReads).toEqual([
      {
        recipientId: "7",
        workflows: expect.any(Array),
        olderThan: CUTOFF,
      },
    ]);
  });

  const DISCUSSION = [
    "instructor-new-reply",
    "new-question",
    "new-reply",
    "question-answered",
  ];

  it.each([
    ["discussion", DISCUSSION],
    [
      "your-progress",
      ["course-completed", "halfway", "inactive", "not-started"],
    ],
    ["courses-and-refunds", ["new-material", "refund-request-decided"]],
    // An Instructor with an Enrollment gets Student Discussion types too, and
    // the tab's feed (filtered by category) shows them, so it reads them.
    ["questions-and-replies", DISCUSSION],
    ["course-activity", ["course-activity"]],
  ])("the %s tab sends its own workflows", async (tab, workflows) => {
    const { knock } = await readTab(tab);

    expect(knock.bulkReads).toHaveLength(1);
    expect([...(knock.bulkReads[0].workflows ?? [])].sort()).toEqual(workflows);
  });

  const typeTabs = inboxFilters.filter(
    (tab): tab is InboxTab => tab !== "all" && tab !== "unread"
  );

  it.each(typeTabs)(
    "the %s tab reads exactly the types its feed shows",
    (tab) => {
      const categories: string[] = categoriesForTab(tab);
      const shownByFeed = Object.entries(notificationCatalogue)
        .filter(([, type]) => categories.includes(type.category))
        .map(([key]) => key)
        .sort();

      expect([...(workflowsForTab(tab) ?? [])].sort()).toEqual(shownByFeed);
    }
  );

  it.each(["all", "unread"])(
    "the %s tab sends no workflow filter",
    async (tab) => {
      const { knock } = await readTab(tab);

      expect(knock.bulkReads).toEqual([
        { recipientId: "7", workflows: null, olderThan: CUTOFF },
      ]);
    }
  );
});

describe("markTabRead: the cutoff", () => {
  it.each([
    ["2026-11-28T12:00:00.123456Z", "2026-11-28T12:00:01.000Z"],
    ["2026-11-28T12:00:00.999999Z", "2026-11-28T12:00:01.000Z"],
    ["2026-11-28T12:00:00.000001Z", "2026-11-28T12:00:01.000Z"],
    ["2026-11-28T23:59:59.5Z", "2026-11-29T00:00:00.000Z"],
  ])("rounds %s up to the next whole second", async (before, cutoff) => {
    const { knock } = await readTab("all", before);

    expect(knock.bulkReads[0].olderThan).toBe(cutoff);
  });

  it("moves a timestamp that is already a whole second on to the next one, so that item is covered", async () => {
    const { knock } = await readTab("all", "2026-11-28T12:00:00Z");

    expect(knock.bulkReads[0].olderThan).toBe("2026-11-28T12:00:01.000Z");
  });

  it("rounds a timestamp with an offset in UTC", async () => {
    const { knock } = await readTab("all", "2026-11-28T06:00:00.25-06:00");

    expect(knock.bulkReads[0].olderThan).toBe("2026-11-28T12:00:01.000Z");
  });
});

describe("markTabRead: responses", () => {
  it("returns 204 and calls nothing when Knock is not configured", async () => {
    const response = await markTabRead(7, null, {
      tab: "all",
      before: BEFORE,
    });

    expect(response.status).toBe(204);
  });

  it("throws a 401 when there is no session user", async () => {
    const knock = createFakeKnock();

    await expect(
      markTabRead(null, knock, { tab: "all", before: BEFORE })
    ).rejects.toMatchObject({ init: { status: 401 } });
    await expect(
      markTabRead(null, null, { tab: "all", before: BEFORE })
    ).rejects.toMatchObject({ init: { status: 401 } });
    expect(knock.bulkReads).toEqual([]);
  });

  it.each([
    ["an unknown tab", { tab: "everything", before: BEFORE }],
    ["a missing cutoff", { tab: "all" }],
    ["a cutoff that isn't a timestamp", { tab: "all", before: "yesterday" }],
    ["a body that isn't an object", null],
  ])("throws a 400 for %s", async (_, body) => {
    const knock = createFakeKnock();

    await expect(markTabRead(7, knock, body)).rejects.toMatchObject({
      init: { status: 400 },
    });
    expect(knock.bulkReads).toEqual([]);
  });

  it("throws a 502 when Knock fails, so the Inbox rolls back", async () => {
    const knock = createFakeKnock();
    knock.failNext("bulkRead");

    await expect(
      markTabRead(7, knock, { tab: "discussion", before: BEFORE })
    ).rejects.toMatchObject({ init: { status: 502 } });
    expect(knock.bulkReads).toEqual([]);
  });

  it("throws a 502 when Knock refuses it", async () => {
    const knock = createFakeKnock();
    knock.failNext(
      "bulkRead",
      new KnockApiError("Too many requests", { status: 429 })
    );

    await expect(
      markTabRead(7, knock, { tab: "all", before: BEFORE })
    ).rejects.toMatchObject({ init: { status: 502 } });
  });
});
