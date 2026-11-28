import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { NavLink } from "react-router";
import {
  KnockFeedProvider,
  KnockProvider,
  useKnockFeed,
  useNotificationStore,
} from "@knocklabs/react";
import {
  NetworkStatus,
  type Feed,
  type FeedClientOptions,
  type FeedEventPayload,
  type FeedItem,
} from "@knocklabs/client";
import type Knock from "@knocklabs/client";
import {
  Bell,
  BookOpen,
  ChartColumn,
  MessageSquare,
  Receipt,
  TrendingUp,
  Trophy,
  type LucideIcon,
} from "lucide-react";
import {
  notificationType,
  type NotificationIcon,
} from "~/lib/notifications/catalogue";
import { cn } from "~/lib/utils";

// ─── Notifications on the client ───
// The subtree under NotificationsRoot (Knock provider, badge, Inbox) is keyed
// on the Cadence user id by the app layout, so a DevUI switch builds a fresh
// Knock client with an empty store, and signing out unmounts it.
//
// No loader signs a token. The token keeper fetches one from
// /api/notifications/token after hydration and keeps it fresh. Until then the
// provider is disabled (no requests, no socket) and the badge is hidden.
//
// Two feed clients read the same Knock feed:
// - the badge feed (from KnockFeedProvider), filtered to Unread, so its
//   `unseen_count` never counts a read Notification. It is the one to mark
//   seen (and read) for the badge to drop, so toasts should use it too;
// - the Inbox's own feed, which lists read Notifications as well.

export type KnockPublicConfig = { publicApiKey: string; feedChannelId: string };

/** Renew this long before the token expires. */
const RENEW_LEAD_MS = 5 * 60 * 1000;
/** Then every 60 s, for good. */
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
const DEFAULT_TOKEN_LIFETIME_MS = 60 * 60 * 1000;

const BADGE_FEED_OPTIONS: FeedClientOptions = { status: "unread" };

export type NotificationsState =
  /** No session user, or a Platform Admin (their Notifications are out of scope). */
  | { status: "off" }
  /** No Knock keys in this environment. */
  | { status: "unconfigured" }
  /** Waiting for the first token. */
  | { status: "loading" }
  /** The first token couldn't be fetched; the keeper keeps retrying. */
  | { status: "error"; retry: () => void }
  /** A 401, or a token for another user: stopped for good. */
  | { status: "signed-out" }
  | {
      status: "ready";
      knock: Knock;
      feedChannelId: string;
      /** The badge feed: Unread only. */
      badgeFeed: Feed;
      /** Whether the badge feed has loaded at least once. */
      badgeLoaded: boolean;
      /** Bumps on every renewed token: refetch so missed items appear. */
      renewals: number;
      /** Bumps on every real-time arrival. */
      arrivals: number;
    };

const NotificationsContext = createContext<NotificationsState>({
  status: "off",
});

export function useNotificationsState(): NotificationsState {
  return useContext(NotificationsContext);
}

// ─── Token keeper ───

type KeeperState =
  | { status: "loading" | "unconfigured" | "signed-out" }
  | { status: "error"; retry: () => void }
  | { status: "ready"; token: string; renewals: number };

type TokenBody = { userId: string; token: string };

function isTokenBody(value: unknown): value is TokenBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "userId" in value &&
    "token" in value &&
    typeof value.userId === "string" &&
    typeof value.token === "string"
  );
}

/**
 * The token's lifetime, from its own `iat` and `exp` (both the server's
 * clock), so the renewal is timed from arrival and client skew can't move it.
 */
function tokenLifetimeMs(token: string): number {
  try {
    const payload: unknown = JSON.parse(
      atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))
    );
    if (
      typeof payload === "object" &&
      payload !== null &&
      "iat" in payload &&
      "exp" in payload &&
      typeof payload.iat === "number" &&
      typeof payload.exp === "number" &&
      payload.exp > payload.iat
    ) {
      return (payload.exp - payload.iat) * 1000;
    }
  } catch {
    // Fall through to the endpoint's documented lifetime.
  }
  return DEFAULT_TOKEN_LIFETIME_MS;
}

type FetchOutcome =
  | { kind: "token"; token: string }
  | { kind: "stop"; status: "unconfigured" | "signed-out" }
  | { kind: "retry" };

async function fetchToken(userId: string): Promise<FetchOutcome> {
  let response: Response;
  try {
    response = await fetch("/api/notifications/token", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
  } catch {
    return { kind: "retry" };
  }
  if (response.status === 401) return { kind: "stop", status: "signed-out" };
  if (response.status === 204) return { kind: "stop", status: "unconfigured" };
  if (!response.ok) return { kind: "retry" };

  const body: unknown = await response.json().catch(() => null);
  if (!isTokenBody(body)) return { kind: "retry" };
  // Never swap the feed to another user under the page.
  if (body.userId !== userId) return { kind: "stop", status: "signed-out" };
  return { kind: "token", token: body.token };
}

function useTokenKeeper(userId: string): KeeperState {
  const [state, setState] = useState<KeeperState>({ status: "loading" });

  useEffect(() => {
    let disposed = false;
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let token: string | null = null;
    let renewals = 0;
    let failures = 0;
    /** Wall-clock time to renew at, set from the token's arrival. */
    let renewAt = 0;

    function schedule(delayMs: number) {
      clearTimeout(timer);
      timer = setTimeout(() => void renew(), Math.max(0, delayMs));
    }

    async function renew() {
      if (disposed || stopped || inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      const outcome = await fetchToken(userId);
      inFlight = false;
      if (disposed || stopped) return;

      if (outcome.kind === "stop") {
        stopped = true;
        setState({ status: outcome.status });
        return;
      }

      if (outcome.kind === "retry") {
        failures += 1;
        schedule(
          RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1]
        );
        // Keep using the current token, if any, until Knock rejects it.
        if (token === null) {
          setState({ status: "error", retry: () => void renew() });
        }
        return;
      }

      if (token !== null) renewals += 1;
      token = outcome.token;
      failures = 0;
      renewAt =
        Date.now() + Math.max(tokenLifetimeMs(token) - RENEW_LEAD_MS, 30_000);
      schedule(renewAt - Date.now());
      setState({ status: "ready", token, renewals });
    }

    // Timers can stall while a laptop sleeps, so catch up when it wakes.
    function onVisibilityChange() {
      if (document.visibilityState === "visible" && Date.now() >= renewAt) {
        void renew();
      }
    }
    function onOnline() {
      void renew();
    }

    void renew();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };
  }, [userId]);

  return state;
}

// ─── Root ───

export function NotificationsRoot({
  userId,
  knock,
  children,
}: {
  /** The session user, or null when there is none or it is a Platform Admin. */
  userId: number | null;
  knock: KnockPublicConfig | null;
  children: ReactNode;
}) {
  if (userId === null) {
    return (
      <NotificationsContext.Provider value={{ status: "off" }}>
        {children}
      </NotificationsContext.Provider>
    );
  }
  if (!knock) {
    return (
      <NotificationsContext.Provider value={{ status: "unconfigured" }}>
        {children}
      </NotificationsContext.Provider>
    );
  }
  return (
    <ConfiguredRoot userId={String(userId)} knock={knock}>
      {children}
    </ConfiguredRoot>
  );
}

function ConfiguredRoot({
  userId,
  knock,
  children,
}: {
  userId: string;
  knock: KnockPublicConfig;
  children: ReactNode;
}) {
  const keeper = useTokenKeeper(userId);
  const ready = keeper.status === "ready";

  return (
    <KnockProvider
      apiKey={knock.publicApiKey}
      user={{ id: userId }}
      identificationStrategy="skip"
      userToken={ready ? keeper.token : undefined}
      enabled={ready}
    >
      <KnockFeedProvider
        feedId={knock.feedChannelId}
        defaultFeedOptions={BADGE_FEED_OPTIONS}
      >
        {/* One tree shape in every state, so the page never remounts. */}
        <FeedBridge feedChannelId={knock.feedChannelId} keeper={keeper}>
          {children}
        </FeedBridge>
      </KnockFeedProvider>
    </KnockProvider>
  );
}

function FeedBridge({
  feedChannelId,
  keeper,
  children,
}: {
  feedChannelId: string;
  keeper: KeeperState;
  children: ReactNode;
}) {
  const { knock, feedClient } = useKnockFeed();
  const [loadedFeed, setLoadedFeed] = useState<Feed | null>(null);
  const [arrivals, setArrivals] = useState(0);
  const ready = keeper.status === "ready";
  const renewals = ready ? keeper.renewals : 0;

  useEffect(() => {
    const onPage = () => setLoadedFeed(feedClient);
    const onRealtime = () => {
      setLoadedFeed(feedClient);
      setArrivals((n) => n + 1);
    };
    feedClient.on("items.received.page", onPage);
    feedClient.on("items.received.realtime", onRealtime);
    return () => {
      feedClient.off("items.received.page", onPage);
      feedClient.off("items.received.realtime", onRealtime);
    };
  }, [feedClient]);

  // Headless: fetch once the token is there, and again after each renewal,
  // so anything missed while the socket was down appears (as a page, so it
  // never toasts). An unauthenticated client skips the fetch.
  useEffect(() => {
    if (ready) void feedClient.fetch();
  }, [ready, feedClient, renewals]);

  const value: NotificationsState = ready
    ? {
        status: "ready",
        knock,
        feedChannelId,
        badgeFeed: feedClient,
        badgeLoaded: loadedFeed === feedClient,
        renewals,
        arrivals,
      }
    : keeper;

  return (
    <NotificationsContext.Provider value={value}>
      {children}
    </NotificationsContext.Provider>
  );
}

// ─── Sidebar item and badge ───

export function NotificationsNavItem() {
  const notifications = useNotificationsState();
  if (notifications.status === "off") return null;

  return (
    <NavLink
      to="/notifications"
      className={({ isActive }) =>
        cn(
          "flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
          isActive
            ? "bg-sidebar-accent text-sidebar-accent-foreground"
            : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        )
      }
    >
      <Bell
        // A new key restarts the animation on every arrival.
        key={notifications.status === "ready" ? notifications.arrivals : 0}
        className={cn(
          "size-4 origin-top",
          notifications.status === "ready" &&
            notifications.arrivals > 0 &&
            "animate-bell-ring"
        )}
      />
      Notifications
      {notifications.status === "ready" && notifications.badgeLoaded && (
        <UnseenBadge feed={notifications.badgeFeed} />
      )}
    </NavLink>
  );
}

/** Unseen count. Hidden, not 0, while the feed is failing or has nothing new. */
function UnseenBadge({ feed }: { feed: Feed }) {
  const { metadata, networkStatus } = useNotificationStore(feed);
  if (networkStatus === NetworkStatus.error || metadata.unseen_count === 0) {
    return null;
  }
  const count = metadata.unseen_count;
  return (
    <span
      className="ml-auto rounded-full bg-primary px-1.5 py-0.5 text-xs leading-none font-semibold text-primary-foreground"
      aria-label={`${count} unseen`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

// ─── Reading feed items ───

/** The item's link: the template's action URL, else `data.url`. */
export function actionUrl(item: FeedItem): string | null {
  for (const block of item.blocks) {
    if (block.name === "action_url" && "rendered" in block && block.rendered) {
      return block.rendered;
    }
  }
  const url = item.data?.url;
  return typeof url === "string" ? url : null;
}

/** When the event happened (`occurred_at`), not when Knock received it. */
export function occurredAt(item: FeedItem): Date {
  const occurred = item.data?.occurred_at;
  const parsed = typeof occurred === "string" ? Date.parse(occurred) : NaN;
  return new Date(Number.isNaN(parsed) ? Date.parse(item.inserted_at) : parsed);
}

export function courseTitle(item: FeedItem): string | null {
  const title = item.data?.course_title;
  return typeof title === "string" && title.length > 0 ? title : null;
}

function bodyHtml(item: FeedItem): string {
  for (const block of item.blocks) {
    if (block.name === "body" && "rendered" in block) return block.rendered;
  }
  return "";
}

const ALLOWED_TAGS: Record<string, "strong" | "em" | "code" | "br"> = {
  STRONG: "strong",
  B: "strong",
  EM: "em",
  I: "em",
  CODE: "code",
  BR: "br",
};

/**
 * Turns Knock's rendered Markdown into React nodes, keeping only emphasis.
 * Titles and names come from users, so the HTML is never injected as is.
 */
function toNodes(node: Node, key: string): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (!(node instanceof Element)) return null;
  const children = Array.from(node.childNodes).map((child, index) =>
    toNodes(child, `${key}.${index}`)
  );
  const tag = ALLOWED_TAGS[node.tagName];
  if (tag === "br") return <br key={key} />;
  if (tag === "strong") return <strong key={key}>{children}</strong>;
  if (tag === "em") return <em key={key}>{children}</em>;
  if (tag === "code") return <code key={key}>{children}</code>;
  // Paragraphs and anything else: keep the text, drop the element.
  return <span key={key}>{children}</span>;
}

const ICONS: Record<NotificationIcon, LucideIcon> = {
  discussion: MessageSquare,
  progress: TrendingUp,
  completed: Trophy,
  course: BookOpen,
  refund: Receipt,
  "course-activity": ChartColumn,
};

/** The item's type icon, from its catalogue entry (a bell for an unknown type). */
export function typeIcon(item: FeedItem): LucideIcon {
  const type = notificationType(item.source.key);
  return type ? ICONS[type.icon] : Bell;
}

/** The item's wording. Client only: feed items never render during SSR. */
export function NotificationBody({ item }: { item: FeedItem }) {
  const doc = new DOMParser().parseFromString(bodyHtml(item), "text/html");
  return (
    <>
      {Array.from(doc.body.childNodes).map((child, index) =>
        toNodes(child, String(index))
      )}
    </>
  );
}

export type { Feed, FeedEventPayload, FeedItem };
