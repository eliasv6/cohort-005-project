import { useCallback, useEffect, useRef, useState } from "react";
import { BellOff, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader } from "~/components/ui/card";
import { Label } from "~/components/ui/label";
import { Skeleton } from "~/components/ui/skeleton";
import { Switch } from "~/components/ui/switch";
import type { NotificationCategory } from "~/lib/notifications/catalogue";
import {
  mutableCategories,
  notificationPreferencesSchema,
  type NotificationPreferences,
  type PreferenceRole,
  type PreferenceUpdate,
} from "~/lib/notifications/preferences";

// ─── Notifications card on /settings ───
// One switch per category the user's role can mute, on by default. It loads
// after hydration from GET /api/notifications/preferences. A switch changes
// straight away, then PUTs, and rolls back if saving fails. Platform Admins
// don't get the card. Key it on the user id, so a DevUI user switch refetches.
//
// Under "Your progress", anyone who muted courses from Inbox rows sees them,
// each with Unmute. An Instructor (no Your progress switch) gets the list as
// its own row. Unmuting waits for the server, which re-arms that
// course's nudges, then drops the course from the list.

const ENDPOINT = "/api/notifications/preferences";

const LABELS: Record<
  PreferenceRole,
  Partial<Record<NotificationCategory, { title: string; description: string }>>
> = {
  student: {
    discussion: {
      title: "Discussion",
      description: "Answers and Replies in threads you've taken part in.",
    },
    motivation: {
      title: "Your progress",
      description:
        "Nudges to start or pick up a course, plus halfway and Completed.",
    },
    courses: {
      title: "New material from my courses",
      description:
        "New lessons announced by your Instructors. Refund decisions always arrive.",
    },
  },
  instructor: {
    discussion: {
      title: "Questions & Replies",
      description: "New Questions and Replies on your courses.",
    },
    "course-activity": {
      title: "Course Activity",
      description: "Summaries of new Enrollments, ratings and Completions.",
    },
  },
};

type Categories = NotificationPreferences["categories"];
type MutedCourses = NotificationPreferences["courses"];

type CardState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "unconfigured" }
  | { status: "ready"; categories: Categories; courses: MutedCourses };

async function requestPreferences(
  init?: RequestInit
): Promise<NotificationPreferences | "unconfigured"> {
  const response = await fetch(ENDPOINT, {
    ...init,
    headers: { Accept: "application/json", ...init?.headers },
    cache: "no-store",
  });
  if (response.status === 204) return "unconfigured";
  if (!response.ok) throw new Error(`Preferences request failed: ${response.status}`);
  return notificationPreferencesSchema.parse(await response.json());
}

function setMuted(
  categories: Categories,
  category: NotificationCategory,
  muted: boolean
): Categories {
  return categories.map((entry) =>
    entry.category === category ? { ...entry, muted } : entry
  );
}

export function NotificationPreferencesCard({
  role,
}: {
  role: PreferenceRole;
}) {
  const [state, setState] = useState<CardState>({ status: "loading" });
  // What the server last confirmed per category, to roll back to.
  const confirmed = useRef(new Map<NotificationCategory, boolean>());
  // The latest request per category, so an older answer can't win.
  const latest = useRef(new Map<NotificationCategory, number>());
  const nextRequest = useRef(0);

  const load = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const result = await requestPreferences();
      if (result === "unconfigured") {
        setState({ status: "unconfigured" });
        return;
      }
      confirmed.current = new Map(
        result.categories.map((entry) => [entry.category, entry.muted])
      );
      setState({
        status: "ready",
        categories: result.categories,
        courses: result.courses,
      });
    } catch {
      setState({ status: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const change = useCallback(
    async (category: NotificationCategory, muted: boolean) => {
      const request = ++nextRequest.current;
      latest.current.set(category, request);
      const isLatest = () => latest.current.get(category) === request;
      setState((current) =>
        current.status === "ready"
          ? { ...current, categories: setMuted(current.categories, category, muted) }
          : current
      );

      const update: PreferenceUpdate = { kind: "category", category, muted };
      try {
        const result = await requestPreferences({
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(update),
        });
        if (result === "unconfigured") throw new Error("Knock is not configured");
        const stored = result.categories.find(
          (entry) => entry.category === category
        );
        if (!stored) throw new Error(`No ${category} in the response`);
        confirmed.current.set(category, stored.muted);
        if (!isLatest()) return;
        setState((current) =>
          current.status === "ready"
            ? {
                ...current,
                categories: setMuted(current.categories, category, stored.muted),
              }
            : current
        );
      } catch {
        if (!isLatest()) return;
        const previous = confirmed.current.get(category) ?? false;
        setState((current) =>
          current.status === "ready"
            ? {
                ...current,
                categories: setMuted(current.categories, category, previous),
              }
            : current
        );
        toast.error("Couldn't save your Notification settings. Try again.");
      }
    },
    []
  );

  const [unmuting, setUnmuting] = useState<ReadonlySet<number>>(new Set());

  const unmuteCourse = useCallback(async (courseId: number) => {
    setUnmuting((current) => new Set(current).add(courseId));
    const update: PreferenceUpdate = { kind: "course", courseId, muted: false };
    try {
      const result = await requestPreferences({
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update),
      });
      if (result === "unconfigured") throw new Error("Knock is not configured");
      setState((current) =>
        current.status === "ready"
          ? { ...current, courses: result.courses }
          : current
      );
    } catch {
      toast.error("Couldn't unmute that course. Try again.");
    } finally {
      setUnmuting((current) => {
        const next = new Set(current);
        next.delete(courseId);
        return next;
      });
    }
  }, []);

  return (
    <Card className="mt-8 max-w-md">
      <CardHeader>
        <h2 className="text-lg font-semibold">Notifications</h2>
        <p className="text-sm text-muted-foreground">
          Muting stops new Notifications. Your Inbox stays as it is.
        </p>
      </CardHeader>
      <CardContent>
        {state.status === "loading" && (
          <PreferenceSkeleton rows={mutableCategories[role].length} />
        )}
        {state.status === "error" && <PreferenceError onRetry={load} />}
        {state.status === "unconfigured" && (
          <div className="flex items-start gap-3 text-sm text-muted-foreground">
            <BellOff className="mt-0.5 size-4 shrink-0" />
            <p>Notifications aren't configured in this environment.</p>
          </div>
        )}
        {state.status === "ready" && (
          <ul className="space-y-4">
            {state.categories.map(({ category, muted }) => {
              const label = LABELS[role][category];
              if (!label) return null;
              const id = `notification-category-${category}`;
              return (
                <li
                  key={category}
                  className="flex flex-wrap items-start gap-x-4 gap-y-3"
                >
                  <div className="flex-1 space-y-1">
                    <Label htmlFor={id}>{label.title}</Label>
                    <p
                      id={`${id}-description`}
                      className="text-sm text-muted-foreground"
                    >
                      {label.description}
                    </p>
                  </div>
                  <Switch
                    id={id}
                    className="mt-0.5"
                    checked={!muted}
                    onCheckedChange={(on) => void change(category, !on)}
                    aria-describedby={`${id}-description`}
                  />
                  {category === "motivation" && (
                    <MutedCourseList
                      courses={state.courses}
                      unmuting={unmuting}
                      onUnmute={(courseId) => void unmuteCourse(courseId)}
                    />
                  )}
                </li>
              );
            })}
            {/* An Instructor with an Enrollment has no Your progress switch,
                but can mute a course from Inbox rows, so they need Unmute. */}
            {!state.categories.some(({ category }) => category === "motivation") &&
              state.courses.length > 0 && (
                <li className="flex flex-wrap items-start gap-x-4 gap-y-3">
                  <div className="flex-1 space-y-1">
                    <p className="text-sm font-medium">Your progress</p>
                    <p className="text-sm text-muted-foreground">
                      Courses you take whose progress Notifications you muted
                      from your Inbox.
                    </p>
                  </div>
                  <MutedCourseList
                    courses={state.courses}
                    unmuting={unmuting}
                    onUnmute={(courseId) => void unmuteCourse(courseId)}
                  />
                </li>
              )}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function MutedCourseList({
  courses,
  unmuting,
  onUnmute,
}: {
  courses: MutedCourses;
  unmuting: ReadonlySet<number>;
  onUnmute: (courseId: number) => void;
}) {
  if (courses.length === 0) return null;
  return (
    <div className="basis-full rounded-md border bg-muted/30 px-3 py-2">
      <p className="text-xs font-medium text-muted-foreground">
        Muted for these courses
      </p>
      <ul className="mt-1 divide-y">
        {courses.map((course) => (
          <li
            key={course.courseId}
            className="flex items-center justify-between gap-3 py-1.5"
          >
            <span className="min-w-0 truncate text-sm">{course.title}</span>
            <Button
              variant="outline"
              size="xs"
              disabled={unmuting.has(course.courseId)}
              onClick={() => onUnmute(course.courseId)}
              aria-label={`Unmute ${course.title}`}
            >
              Unmute
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreferenceSkeleton({ rows }: { rows: number }) {
  return (
    <ul className="space-y-4" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, index) => (
        <li key={index} className="flex items-start gap-4">
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-56" />
          </div>
          <Skeleton className="h-[1.15rem] w-8 rounded-full" />
        </li>
      ))}
    </ul>
  );
}

function PreferenceError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex items-center gap-3" role="alert">
      <TriangleAlert className="size-4 shrink-0 text-muted-foreground" />
      <p className="flex-1 text-sm font-medium">
        Couldn't load your Notification settings
      </p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
