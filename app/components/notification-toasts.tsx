import { useEffect, useRef } from "react";
import { useNavigate, type NavigateFunction } from "react-router";
import { toast } from "sonner";
import { MessageSquare, X } from "lucide-react";
import {
  actionUrl,
  courseTitle,
  NotificationBody,
  occurredAt,
  useNotificationsState,
  type Feed,
  type FeedEventPayload,
  type FeedItem,
} from "~/components/notifications";
import { isWorkflowKey, type WorkflowKey } from "~/lib/notifications/catalogue";

// ─── Discussion toasts ───
// Real-time arrivals on the badge feed toast when they are Discussion
// Notifications under 5 minutes old. Items fetched as a page (first load,
// recovery after a renewal) never toast. Everything else stays silent: badge
// and Inbox only. Toasts are custom sonner toasts drawn with Cadence's
// tokens, so they follow dark mode; Cadence's other toasts are untouched.

/** Older events don't toast: they'd pop up as if new (after an outage, say). */
export const TOAST_MAX_AGE_MS = 5 * 60 * 1000;

/** Discussion toasts on screen at once; the rest are queued. */
const MAX_TOASTS = 3;

/**
 * Whether a real-time arrival toasts: a Discussion Notification, still
 * unread, whose event happened under 5 minutes ago. A client clock that
 * runs behind the server's (a negative age) still toasts.
 */
export function shouldToast(item: FeedItem, now: Date): boolean {
  if (!item.source.categories.includes("discussion")) return false;
  if (item.read_at !== null || item.archived_at !== null) return false;
  return now.getTime() - occurredAt(item).getTime() < TOAST_MAX_AGE_MS;
}

const ACTION_LABELS: Partial<Record<WorkflowKey, string>> = {
  "question-answered": "Read the Answer",
  "new-question": "Answer",
  "new-reply": "View thread",
  "instructor-new-reply": "View thread",
};

export type ToastQueue<T extends { id: string }> = {
  /** Takes an arrival. Returns it if it shows now, or [] if queued or a repeat. */
  add(item: T): T[];
  /**
   * A shown toast closed. Returns the queued items to show in its place,
   * skipping those `stillToasts` turns down by the time their turn comes.
   */
  close(id: string, stillToasts: (item: T) => boolean): T[];
  /** Ids on screen, oldest first. */
  showing(): string[];
};

/** At most `limit` toasts on screen; the rest wait in arrival order. */
export function createToastQueue<T extends { id: string }>(
  limit: number
): ToastQueue<T> {
  const taken = new Set<string>();
  const shown = new Set<string>();
  const waiting: T[] = [];

  return {
    add(item) {
      if (taken.has(item.id)) return [];
      taken.add(item.id);
      if (shown.size >= limit) {
        waiting.push(item);
        return [];
      }
      shown.add(item.id);
      return [item];
    },
    close(id, stillToasts) {
      if (!shown.delete(id)) return [];
      const next: T[] = [];
      while (shown.size < limit) {
        const item = waiting.shift();
        if (item === undefined) break;
        if (!stillToasts(item)) continue;
        shown.add(item.id);
        next.push(item);
      }
      return next;
    },
    showing: () => [...shown],
  };
}

/** The toast's action, worded for its type. */
export function toastActionLabel(item: FeedItem): string {
  return (
    (isWorkflowKey(item.source.key) && ACTION_LABELS[item.source.key]) ||
    "View thread"
  );
}

// ─── The listener ───

/**
 * Renders nothing: it listens to the badge feed and raises the toasts. Mount
 * it once inside NotificationsRoot, next to the sonner `<Toaster>`. The
 * subtree is keyed on the user, so a DevUI switch drops this user's toasts.
 */
export function NotificationToasts() {
  const notifications = useNotificationsState();
  const feed =
    notifications.status === "ready" ? notifications.badgeFeed : null;
  const navigate = useNavigate();

  // Read at click time, so a toast acts through the current feed client.
  const feedRef = useRef(feed);
  const navigateRef = useRef(navigate);
  useEffect(() => {
    feedRef.current = feed;
    navigateRef.current = navigate;
  });

  const toasterRef = useRef<Toaster | null>(null);
  useEffect(() => {
    const toaster = createToaster(feedRef, navigateRef);
    toasterRef.current = toaster;
    return () => {
      toasterRef.current = null;
      toaster.stop();
    };
  }, []);

  useEffect(() => {
    if (!feed) return;
    const onRealtime = (payload: FeedEventPayload) => {
      const now = new Date();
      for (const item of payload.items) {
        if (shouldToast(item, now)) toasterRef.current?.add(item);
      }
    };
    feed.on("items.received.realtime", onRealtime);
    return () => feed.off("items.received.realtime", onRealtime);
  }, [feed]);

  return null;
}

type Toaster = { add(item: FeedItem): void; stop(): void };

function createToaster(
  feedRef: { current: Feed | null },
  navigateRef: { current: NavigateFunction }
): Toaster {
  const queue = createToastQueue<FeedItem>(MAX_TOASTS);
  let stopped = false;
  const toastId = (itemId: string) => `notification-${itemId}`;

  /** The store's copy, which knows if the item was read since it arrived. */
  function latest(item: FeedItem): FeedItem {
    const items = feedRef.current?.getState().items ?? [];
    return items.find((stored) => stored.id === item.id) ?? item;
  }

  function closed(item: FeedItem) {
    if (stopped) return;
    const now = new Date();
    for (const next of queue.close(item.id, (queued) =>
      shouldToast(latest(queued), now)
    )) {
      show(next);
    }
  }

  /** A read Notification is always seen, so the badge drops too. */
  function open(item: FeedItem) {
    const feed = feedRef.current;
    if (feed) {
      void feed.markAsSeen(item);
      void feed.markAsRead(item);
    }
    const url = actionUrl(item);
    if (!url) return;
    if (url.startsWith("/")) void navigateRef.current(url);
    else window.location.assign(url);
  }

  function show(item: FeedItem) {
    toast.custom(
      (id) => (
        <DiscussionToast
          item={item}
          onAction={() => {
            open(item);
            toast.dismiss(id);
          }}
          onDismiss={() => toast.dismiss(id)}
        />
      ),
      {
        id: toastId(item.id),
        onDismiss: () => closed(item),
        onAutoClose: () => closed(item),
      }
    );
  }

  return {
    add(item) {
      if (stopped) return;
      for (const next of queue.add(item)) show(next);
    },
    stop() {
      stopped = true;
      for (const id of queue.showing()) toast.dismiss(toastId(id));
    },
  };
}

// ─── The toast ───

function DiscussionToast({
  item,
  onAction,
  onDismiss,
}: {
  item: FeedItem;
  onAction: () => void;
  onDismiss: () => void;
}) {
  const course = courseTitle(item);

  return (
    <div className="relative flex w-[var(--width)] items-start gap-3 rounded-lg border bg-popover p-4 pr-9 text-sm text-popover-foreground shadow-lg">
      {/* The Inbox's Discussion icon. */}
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <MessageSquare className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="leading-snug">
          <NotificationBody item={item} />
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {course && (
            <span className="max-w-[12rem] truncate rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              {course}
            </span>
          )}
          <button
            type="button"
            onClick={onAction}
            className="ml-auto rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {toastActionLabel(item)}
          </button>
        </div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="absolute top-2 right-2 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
