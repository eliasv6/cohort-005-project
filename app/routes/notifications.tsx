import { useEffect, useState } from "react";
import {
  data,
  isRouteErrorResponse,
  Link,
  useNavigate,
  useSearchParams,
} from "react-router";
import { useNotifications, useNotificationStore } from "@knocklabs/react";
import { NetworkStatus, type FeedClientOptions } from "@knocklabs/client";
import { toast } from "sonner";
import {
  Bell,
  BellOff,
  BookOpen,
  ChartColumn,
  Check,
  CheckCheck,
  EllipsisVertical,
  LogOut,
  MessageSquare,
  Receipt,
  Settings,
  TrendingUp,
  Trophy,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import type { Route } from "./+types/notifications";
import {
  courseTitle,
  NotificationBody,
  occurredAt,
  actionUrl,
  useNotificationsState,
  type Feed,
  type FeedEventPayload,
  type FeedItem,
} from "~/components/notifications";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Skeleton } from "~/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { db } from "~/db";
import { UserRole, users } from "~/db/schema";
import { eq } from "drizzle-orm";
import {
  categoriesForTab,
  inboxTabLabels,
  inboxTabsByRole,
  type InboxFilter,
} from "~/lib/notifications/catalogue";
import type { PreferenceUpdate } from "~/lib/notifications/preferences";
import { getCurrentUserId } from "~/lib/session";
import { cn, formatRelativeTime } from "~/lib/utils";

// ─── The Inbox ───
// Rendered on the client: no loader signs a token or reads Knock. The loader
// only checks there is a session user and passes the role for the copy.

export function meta() {
  return [
    { title: "Notifications — Cadence" },
    { name: "description", content: "Your Notifications" },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  const userId = await getCurrentUserId(request);
  if (!userId) {
    throw data(
      "Select a user from the DevUI panel to see your Notifications.",
      {
        status: 401,
      }
    );
  }
  const user = db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!user) throw data("User not found.", { status: 404 });
  return { role: user.role };
}

// Rich mode keeps arrays in `data`, so a New material row can list every
// announced lesson (compact mode drops `data.lessons`).
const INBOX_FEED_OPTIONS: FeedClientOptions = { page_size: 50, mode: "rich" };

/**
 * A tab's own feed query, so its `unread_count` is the tab's. Feeds filter by
 * category; Mark all read filters by the tab's workflow keys (the catalogue
 * keeps the two in step). Null for a tab whose types haven't shipped.
 */
function feedOptionsForTab(tab: InboxFilter): FeedClientOptions | null {
  if (tab === "all") return INBOX_FEED_OPTIONS;
  if (tab === "unread") return { ...INBOX_FEED_OPTIONS, status: "unread" };
  const categories = categoriesForTab(tab);
  if (categories.length === 0) return null;
  return { ...INBOX_FEED_OPTIONS, workflow_categories: categories };
}

function tabsForRole(role: UserRole): InboxFilter[] {
  return inboxTabsByRole[
    role === UserRole.Instructor ? "instructor" : "student"
  ];
}

export default function NotificationsPage({
  loaderData,
}: Route.ComponentProps) {
  const state = useNotificationsState();

  return (
    <div className="mx-auto max-w-3xl p-6 lg:p-8">
      <div className="mb-6 flex items-center justify-between gap-4">
        <h1 className="text-2xl font-bold">Notifications</h1>
        <Button asChild variant="ghost" size="sm">
          <Link to="/settings">
            <Settings />
            Settings
          </Link>
        </Button>
      </div>

      {state.status === "off" && (
        <InboxMessage
          icon={BellOff}
          title="No Notifications for Platform Admins"
          body="Notifications are for Students and Instructors."
        />
      )}
      {state.status === "unconfigured" && (
        <InboxMessage
          icon={BellOff}
          title="Notifications aren't configured in this environment"
          body="Add Knock development keys to .env (scripts/setup-knock.sh) and restart the dev server to see them here."
        />
      )}
      {state.status === "loading" && <InboxSkeleton />}
      {state.status === "error" && <InboxError onRetry={state.retry} />}
      {state.status === "signed-out" && (
        <InboxMessage
          icon={LogOut}
          title="You're signed out"
          body="This tab stopped loading Notifications. Sign in again to see them."
        />
      )}
      {state.status === "ready" && (
        <Inbox
          knock={state.knock}
          feedChannelId={state.feedChannelId}
          badgeFeed={state.badgeFeed}
          badgeLoaded={state.badgeLoaded}
          renewals={state.renewals}
          role={loaderData.role}
        />
      )}
    </div>
  );
}

type ReadyState = Extract<
  ReturnType<typeof useNotificationsState>,
  { status: "ready" }
>;

function Inbox({
  knock,
  feedChannelId,
  badgeFeed,
  badgeLoaded,
  renewals,
  role,
}: Omit<ReadyState, "status" | "arrivals"> & { role: UserRole }) {
  const tabs = tabsForRole(role);
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("tab");
  const tab = tabs.find((t) => t === requested) ?? "all";

  useMarkSeenWhileOpen(badgeFeed, badgeLoaded);

  function selectTab(value: string) {
    setSearchParams(
      (params) => {
        if (value === "all") params.delete("tab");
        else params.set("tab", value);
        return params;
      },
      { replace: true, preventScrollReset: true }
    );
  }

  const options = feedOptionsForTab(tab);
  return (
    <Tabs value={tab} onValueChange={selectTab} className="gap-4">
      <TabsList className="w-full justify-start overflow-x-auto">
        {tabs.map((t) => (
          <TabsTrigger key={t} value={t}>
            {inboxTabLabels[t]}
          </TabsTrigger>
        ))}
      </TabsList>
      {/* Only the open tab has a feed client; switching builds a fresh one. */}
      <TabsContent value={tab}>
        {options ? (
          <TabFeed
            key={tab}
            tab={tab}
            options={options}
            knock={knock}
            feedChannelId={feedChannelId}
            renewals={renewals}
            role={role}
          />
        ) : (
          <EmptyInbox role={role} />
        )}
      </TabsContent>
    </Tabs>
  );
}

function TabFeed({
  tab,
  options,
  knock,
  feedChannelId,
  renewals,
  role,
}: Pick<ReadyState, "knock" | "feedChannelId" | "renewals"> & {
  tab: InboxFilter;
  options: FeedClientOptions;
  role: UserRole;
}) {
  const feed = useNotifications(knock, feedChannelId, options);
  const { items, metadata, networkStatus, pageInfo } =
    useNotificationStore(feed);
  const [loadedFeed, setLoadedFeed] = useState<Feed | null>(null);
  const [marking, setMarking] = useState(false);
  const loaded = loadedFeed === feed;

  useEffect(() => {
    const onReceived = () => setLoadedFeed(feed);
    feed.on("items.received.*", onReceived);
    return () => feed.off("items.received.*", onReceived);
  }, [feed]);

  // Headless: fetch after mount, and after each renewed token.
  useEffect(() => {
    void feed.fetch();
  }, [feed, renewals]);

  const failed = networkStatus === NetworkStatus.error;
  if (!loaded) {
    return failed ? (
      <InboxError onRetry={() => void feed.fetch()} />
    ) : (
      <InboxSkeleton />
    );
  }

  async function onMarkAllRead() {
    setMarking(true);
    await markAllRead(feed, tab);
    setMarking(false);
  }

  return (
    <div className="space-y-6">
      {metadata.unread_count > 0 && (
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={marking}
            onClick={() => void onMarkAllRead()}
          >
            <CheckCheck />
            Mark all read
          </Button>
        </div>
      )}
      {failed && <InboxError compact onRetry={() => void feed.fetch()} />}
      {items.length === 0 ? (
        <EmptyInbox role={role} />
      ) : (
        <InboxGroups feed={feed} items={items} />
      )}
      {pageInfo.after && (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            disabled={networkStatus === NetworkStatus.fetchMore}
            onClick={() => void feed.fetchNextPage()}
          >
            {networkStatus === NetworkStatus.fetchMore
              ? "Loading…"
              : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Mark all read for the open tab, on the server: it covers the tab's Unread
 * Notifications that aren't loaded yet too, up to the newest loaded one (the
 * server rounds its `inserted_at` up to a whole second). Never the SDK's
 * markAllAsRead(), whose scope ignores the tab. The Inbox updates at once and
 * rolls back if the call fails.
 */
async function markAllRead(feed: Feed, tab: InboxFilter) {
  const { items, metadata } = feed.getState();
  const newest = items.reduce<FeedItem | null>(
    (latest, item) =>
      latest === null ||
      Date.parse(item.inserted_at) > Date.parse(latest.inserted_at)
        ? item
        : latest,
    null
  );
  if (!newest) return;

  const ids = items.filter((item) => item.read_at === null).map((i) => i.id);
  const unreadBefore = metadata.unread_count;
  const store = feed.store.getState();
  store.setItemAttrs(ids, { read_at: new Date().toISOString() });
  store.setMetadata({ ...metadata, unread_count: 0 });

  let ok = false;
  try {
    const response = await fetch("/api/notifications/read-all", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tab, before: newest.inserted_at }),
    });
    ok = response.ok;
  } catch {
    // A network failure rolls back like any other.
  }
  if (ok) return;

  // A real-time arrival during the call sets the server's count, which still
  // includes these, so never go below it.
  const current = feed.store.getState();
  current.setItemAttrs(ids, { read_at: null });
  current.setMetadata({
    ...current.metadata,
    unread_count: Math.max(current.metadata.unread_count, unreadBefore),
  });
  toast.error("Couldn't mark these read. Try again.");
}

/**
 * Opening the Inbox marks everything seen, and so does every later page the
 * badge feed loads (after a renewal). Arrivals while it is open are marked
 * seen one by one, so the badge never counts what is on screen.
 */
function useMarkSeenWhileOpen(badgeFeed: Feed, badgeLoaded: boolean) {
  useEffect(() => {
    if (!badgeLoaded) return;
    const markAllSeen = () => {
      if (badgeFeed.getState().metadata.unseen_count > 0) {
        void badgeFeed.markAllAsSeen();
      }
    };
    const onPage = () => markAllSeen();
    const onRealtime = ({ items }: FeedEventPayload) => {
      const unseen = items.filter((item) => item.seen_at === null);
      if (unseen.length > 0) void badgeFeed.markAsSeen(unseen);
    };

    markAllSeen();
    badgeFeed.on("items.received.page", onPage);
    badgeFeed.on("items.received.realtime", onRealtime);
    return () => {
      badgeFeed.off("items.received.page", onPage);
      badgeFeed.off("items.received.realtime", onRealtime);
    };
  }, [badgeFeed, badgeLoaded]);
}

// ─── Rows ───

type Group = { label: "Today" | "Yesterday" | "Earlier"; items: FeedItem[] };

function startOfDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate()
  ).getTime();
}

function groupByDay(items: FeedItem[], now: Date): Group[] {
  const today = startOfDay(now);
  const yesterday = startOfDay(new Date(today - 12 * 60 * 60 * 1000));
  const groups: Group[] = [
    { label: "Today", items: [] },
    { label: "Yesterday", items: [] },
    { label: "Earlier", items: [] },
  ];
  // A late delivery (after an outage) sorts by when it happened.
  const sorted = [...items].sort(
    (a, b) => occurredAt(b).getTime() - occurredAt(a).getTime()
  );
  for (const item of sorted) {
    const day = startOfDay(occurredAt(item));
    const group = day >= today ? 0 : day >= yesterday ? 1 : 2;
    groups[group].items.push(item);
  }
  return groups.filter((group) => group.items.length > 0);
}

function InboxGroups({ feed, items }: { feed: Feed; items: FeedItem[] }) {
  return (
    <>
      {groupByDay(items, new Date()).map((group) => (
        <section key={group.label}>
          <h2 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {group.label}
          </h2>
          <ul className="divide-y overflow-hidden rounded-lg border bg-card">
            {group.items.map((item) => (
              <InboxRow key={item.id} feed={feed} item={item} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

const ICONS_BY_WORKFLOW: Record<string, LucideIcon> = {
  "refund-request-decided": Receipt,
  "course-completed": Trophy,
};

const ICONS_BY_CATEGORY: Record<string, LucideIcon> = {
  discussion: MessageSquare,
  motivation: TrendingUp,
  courses: BookOpen,
  "course-activity": ChartColumn,
};

function typeIcon(item: FeedItem): LucideIcon {
  const byWorkflow = ICONS_BY_WORKFLOW[item.source.key];
  if (byWorkflow) return byWorkflow;
  for (const category of item.source.categories) {
    const byCategory = ICONS_BY_CATEGORY[category];
    if (byCategory) return byCategory;
  }
  return Bell;
}

/** New material's `data.lessons` titles, in course order (rich mode only). */
function announcedLessons(item: FeedItem): string[] {
  const lessons: unknown = item.data?.lessons;
  if (!Array.isArray(lessons)) return [];
  return lessons.flatMap((lesson: unknown) =>
    typeof lesson === "object" &&
    lesson !== null &&
    "title" in lesson &&
    typeof lesson.title === "string"
      ? [lesson.title]
      : []
  );
}

/** A read Notification is always seen. */
function markRead(feed: Feed, item: FeedItem) {
  if (item.seen_at === null) void feed.markAsSeen(item);
  if (item.read_at === null) void feed.markAsRead(item);
}

// ─── Mute this course ───
// The hover menu of a Your progress row (Not started, Inactive, halfway)
// mutes progress Notifications for its course, through the preferences
// route. The Inbox stays as it is; the course is listed with Unmute on the
// settings card.

const MUTABLE_PROGRESS_WORKFLOWS = new Set(["not-started", "inactive", "halfway"]);

/** The row's course id, if its type can be muted for one course. */
function mutableCourseId(item: FeedItem): number | null {
  if (!MUTABLE_PROGRESS_WORKFLOWS.has(item.source.key)) return null;
  const raw: unknown = item.data?.course_id;
  const id = typeof raw === "string" ? Number(raw) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function setCourseMuted(courseId: number, muted: boolean) {
  const update: PreferenceUpdate = { kind: "course", courseId, muted };
  const response = await fetch("/api/notifications/preferences", {
    method: "PUT",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(update),
  });
  if (!response.ok) throw new Error(`Mute failed: ${response.status}`);
}

async function muteCourse(courseId: number, title: string | null) {
  const name = title ?? "this course";
  try {
    await setCourseMuted(courseId, true);
  } catch {
    toast.error(`Couldn't mute ${name}. Try again.`);
    return;
  }
  toast.success(`Muted progress Notifications for ${name}`, {
    description: "Unmute it any time in Settings.",
    action: {
      label: "Undo",
      onClick: () => {
        setCourseMuted(courseId, false).catch(() =>
          toast.error(`Couldn't unmute ${name}. Try again in Settings.`)
        );
      },
    },
  });
}

function RowMenu({
  courseId,
  course,
}: {
  courseId: number;
  course: string | null;
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="More actions"
          className="absolute top-3 right-8 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        >
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => void muteCourse(courseId, course)}>
          <BellOff />
          Mute this course
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function InboxRow({ feed, item }: { feed: Feed; item: FeedItem }) {
  const navigate = useNavigate();
  const unread = item.read_at === null;
  const mutableCourse = mutableCourseId(item);
  const Icon = typeIcon(item);
  const course = courseTitle(item);
  const occurred = occurredAt(item);
  const lessons = announcedLessons(item);

  function open() {
    markRead(feed, item);
    const url = actionUrl(item);
    if (!url) return;
    if (url.startsWith("/")) navigate(url);
    else window.location.assign(url);
  }

  return (
    <li className="group relative">
      <button
        type="button"
        onClick={open}
        className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
      >
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block text-sm",
              unread ? "font-semibold" : "text-foreground/80"
            )}
          >
            <NotificationBody item={item} />
          </span>
          {lessons.length > 0 && (
            <span className="mt-1 block text-xs text-muted-foreground">
              {lessons.join(" · ")}
            </span>
          )}
          <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {course && (
              <span className="max-w-[16rem] truncate rounded-full bg-muted px-2 py-0.5 font-medium">
                {course}
              </span>
            )}
            <time
              dateTime={occurred.toISOString()}
              title={occurred.toLocaleString()}
            >
              {formatRelativeTime(occurred.toISOString())}
            </time>
          </span>
        </span>
        <span className="flex w-2 shrink-0 justify-center pt-2">
          {unread && (
            <span
              className="size-2 rounded-full bg-primary"
              aria-label="Unread"
            />
          )}
        </span>
      </button>
      {unread && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => markRead(feed, item)}
          className={cn(
            "absolute top-3 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100",
            mutableCourse === null ? "right-8" : "right-16"
          )}
        >
          <Check />
          Mark read
        </Button>
      )}
      {mutableCourse !== null && (
        <RowMenu courseId={mutableCourse} course={course} />
      )}
    </li>
  );
}

// ─── States ───

function InboxSkeleton() {
  return (
    <div className="divide-y rounded-lg border bg-card" aria-busy="true">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-start gap-3 px-4 py-3">
          <Skeleton className="size-8 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

function InboxError({
  onRetry,
  compact = false,
}: {
  onRetry: () => void;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 rounded-lg border bg-card",
        compact ? "px-4 py-3" : "flex-col px-6 py-12 text-center"
      )}
      role="alert"
    >
      <TriangleAlert
        className={cn("text-muted-foreground", compact ? "size-4" : "size-8")}
      />
      <div className={cn(compact && "flex-1")}>
        <p className="text-sm font-medium">Couldn't load your Notifications</p>
        {!compact && (
          <p className="mt-1 text-sm text-muted-foreground">
            The rest of Cadence still works.
          </p>
        )}
      </div>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function InboxMessage({
  icon: Icon,
  title,
  body,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
}) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border bg-card px-6 py-12 text-center">
      <Icon className="size-8 text-muted-foreground" />
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{body}</p>
      </div>
    </div>
  );
}

const EMPTY_COPY: Record<UserRole, string> = {
  [UserRole.Student]:
    "Answers and Replies to your Questions, progress on your courses, new material from your Instructors and Refund decisions will show up here.",
  [UserRole.Instructor]:
    "New Questions on your lessons, Replies in threads you're part of and Course Activity on your courses will show up here.",
  [UserRole.Admin]: "",
};

function EmptyInbox({ role }: { role: UserRole }) {
  return (
    <InboxMessage
      icon={Bell}
      title="You're all caught up"
      body={EMPTY_COPY[role]}
    />
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const message = isRouteErrorResponse(error)
    ? typeof error.data === "string"
      ? error.data
      : error.statusText
    : "Something went wrong.";
  return (
    <div className="mx-auto max-w-3xl p-6 lg:p-8">
      <h1 className="mb-6 text-2xl font-bold">Notifications</h1>
      <InboxMessage icon={BellOff} title="Notifications" body={message} />
    </div>
  );
}
