import { describe, expect, it } from "vitest";
import type { FeedItem } from "@knocklabs/client";
import {
  createToastQueue,
  shouldToast,
  toastActionLabel,
} from "./notification-toasts";

const NOW = new Date("2026-11-28T12:00:00.000Z");

function feedItem({
  id = "msg_1",
  workflow = "new-reply",
  categories = ["discussion"],
  occurredAt = "2026-11-28T11:59:00.000Z",
  readAt = null,
}: {
  id?: string;
  workflow?: string;
  categories?: string[];
  occurredAt?: string;
  readAt?: string | null;
} = {}): FeedItem {
  return {
    __cursor: id,
    id,
    actors: [],
    blocks: [],
    inserted_at: occurredAt,
    updated_at: occurredAt,
    read_at: readAt,
    seen_at: null,
    clicked_at: null,
    interacted_at: null,
    link_clicked_at: null,
    archived_at: null,
    total_actors: 1,
    data: { occurred_at: occurredAt, url: "/courses/sql/lessons/1#comment-2" },
    source: { key: workflow, version_id: "v1", categories },
    tenant: null,
  };
}

describe("which arrivals toast", () => {
  it("toasts a Discussion Notification whose event happened a minute ago", () => {
    expect(shouldToast(feedItem(), NOW)).toBe(true);
  });

  it("never toasts other categories", () => {
    for (const category of ["motivation", "courses", "course-activity"]) {
      expect(shouldToast(feedItem({ categories: [category] }), NOW)).toBe(
        false
      );
    }
  });

  it("stops toasting once the event is 5 minutes old, for example after an outage", () => {
    const justUnder = feedItem({ occurredAt: "2026-11-28T11:55:00.001Z" });
    const exactly = feedItem({ occurredAt: "2026-11-28T11:55:00.000Z" });
    const anHourAgo = feedItem({ occurredAt: "2026-11-28T11:00:00.000Z" });

    expect(shouldToast(justUnder, NOW)).toBe(true);
    expect(shouldToast(exactly, NOW)).toBe(false);
    expect(shouldToast(anHourAgo, NOW)).toBe(false);
  });

  it("uses when the event happened, not when Knock stored the message", () => {
    const item = {
      ...feedItem({ occurredAt: "2026-11-28T11:00:00.000Z" }),
      inserted_at: "2026-11-28T11:59:30.000Z",
    };
    expect(shouldToast(item, NOW)).toBe(false);
  });

  it("still toasts when this browser's clock runs behind the server's", () => {
    const item = feedItem({ occurredAt: "2026-11-28T12:00:20.000Z" });
    expect(shouldToast(item, NOW)).toBe(true);
  });

  it("never toasts a Notification that is already read", () => {
    const item = feedItem({ readAt: "2026-11-28T11:59:30.000Z" });
    expect(shouldToast(item, NOW)).toBe(false);
  });
});

describe("the toast's action", () => {
  it("is worded for the Discussion type", () => {
    const label = (workflow: string) =>
      toastActionLabel(feedItem({ workflow }));

    expect(label("question-answered")).toBe("Read the Answer");
    expect(label("new-reply")).toBe("View thread");
    expect(label("instructor-new-reply")).toBe("View thread");
    expect(label("new-question")).toBe("Answer");
  });
});

describe("the toast stack", () => {
  const ids = (items: FeedItem[]) => items.map((item) => item.id);
  const reply = (id: string) => feedItem({ id });

  it("shows a burst of four Replies as three toasts and queues the fourth until one closes", () => {
    const queue = createToastQueue<FeedItem>(3);

    expect(ids(queue.add(reply("a")))).toEqual(["a"]);
    expect(ids(queue.add(reply("b")))).toEqual(["b"]);
    expect(ids(queue.add(reply("c")))).toEqual(["c"]);
    expect(ids(queue.add(reply("d")))).toEqual([]);
    expect(queue.showing()).toEqual(["a", "b", "c"]);

    expect(ids(queue.close("b", () => true))).toEqual(["d"]);
    expect(queue.showing()).toEqual(["a", "c", "d"]);
  });

  it("toasts an item once, however often it arrives", () => {
    const queue = createToastQueue<FeedItem>(3);
    queue.add(reply("a"));

    expect(queue.add(reply("a"))).toEqual([]);
    queue.close("a", () => true);
    expect(queue.add(reply("a"))).toEqual([]);
  });

  it("skips a queued item that no longer toasts by the time its turn comes", () => {
    const queue = createToastQueue<FeedItem>(1);
    queue.add(reply("a"));
    queue.add(reply("stale"));
    queue.add(reply("b"));

    const next = queue.close("a", (item) => item.id !== "stale");

    expect(ids(next)).toEqual(["b"]);
    expect(queue.showing()).toEqual(["b"]);
  });

  it("ignores closing a toast it isn't showing", () => {
    const queue = createToastQueue<FeedItem>(1);
    queue.add(reply("a"));
    queue.add(reply("b"));

    expect(queue.close("b", () => true)).toEqual([]);
    expect(ids(queue.close("a", () => true))).toEqual(["b"]);
  });
});
