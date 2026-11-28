import { useEffect } from "react";
import { data, isRouteErrorResponse, Link, useFetcher } from "react-router";
import { eq } from "drizzle-orm";
import { toast } from "sonner";
import { z } from "zod";
import { AlertTriangle, BellRing } from "lucide-react";
import type { Route } from "./+types/admin.notifications";
import { db } from "~/db";
import { UserRole, users } from "~/db/schema";
import { getCurrentUserId } from "~/lib/session";
import { parseFormData } from "~/lib/validation";
import * as notifications from "~/lib/notifications.server";
import { Button } from "~/components/ui/button";
import { Card, CardContent } from "~/components/ui/card";

const outboxActionSchema = z.object({
  intent: z.enum(["retry", "discard"]),
  rowId: z.coerce.number().int().positive(),
});

/** Only a Platform Admin sees the outbox. */
async function requirePlatformAdmin(request: Request) {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    throw data(
      "Select a user from the DevUI panel to see the notification outbox.",
      { status: 401 }
    );
  }

  const currentUser = db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(eq(users.id, currentUserId))
    .get();

  if (!currentUser || currentUser.role !== UserRole.Admin) {
    throw data("Only Platform Admins can see the notification outbox.", {
      status: 403,
    });
  }

  return currentUser;
}

export function meta() {
  return [
    { title: "Notification Outbox — Cadence" },
    {
      name: "description",
      content: "Notifications that are stuck or failed on their way to Knock",
    },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  await requirePlatformAdmin(request);
  const now = new Date();

  return {
    now: now.toISOString(),
    problems: notifications.listOutboxProblems(db, now).map((problem) => ({
      ...problem,
      createdAt: problem.createdAt.toISOString(),
      nextAttemptAt: problem.nextAttemptAt?.toISOString() ?? null,
      failedAt: problem.failedAt?.toISOString() ?? null,
    })),
  };
}

export async function action({ request }: Route.ActionArgs) {
  await requirePlatformAdmin(request);

  const parsed = parseFormData(await request.formData(), outboxActionSchema);
  if (!parsed.success) {
    throw data(Object.values(parsed.errors)[0] ?? "Invalid input.", {
      status: 400,
    });
  }

  const { intent, rowId } = parsed.data;
  try {
    if (intent === "retry") {
      notifications.retryOutboxRow(db, new Date(), { rowId });
    } else {
      notifications.discardOutboxRow(db, new Date(), { rowId });
    }
  } catch (error) {
    throw data(error instanceof Error ? error.message : String(error), {
      status: 409,
    });
  }

  return {
    message:
      intent === "retry"
        ? "Retrying now."
        : "Discarded. Its lane carries on without it.",
  };
}

function formatAge(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

type Problem = Route.ComponentProps["loaderData"]["problems"][number];

export default function AdminNotifications({
  loaderData,
}: Route.ComponentProps) {
  const { problems } = loaderData;

  return (
    <div className="mx-auto max-w-7xl p-6 lg:p-8">
      <nav className="mb-6 text-sm text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Home
        </Link>
        <span className="mx-2">/</span>
        <span className="text-foreground">Notification Outbox</span>
      </nav>

      <div className="mb-8">
        <h1 className="text-3xl font-bold">Notification Outbox</h1>
        <p className="mt-1 text-muted-foreground">
          Knock calls that have waited 15 minutes or more, or have failed. Retry
          once the cause is fixed. Discard lets the rest of its lane go on
          without it.
        </p>
      </div>

      {problems.length === 0 ? (
        <Card>
          <CardContent className="p-8 text-center">
            <BellRing className="mx-auto mb-3 size-10 text-muted-foreground" />
            <p className="text-muted-foreground">
              Nothing is stuck. Notifications are reaching Knock.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {problems.map((problem) => (
            <ProblemCard key={problem.id} problem={problem} />
          ))}
        </div>
      )}
    </div>
  );
}

function ProblemCard({ problem }: { problem: Problem }) {
  const fetcher = useFetcher<typeof action>();
  const isSubmitting = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      toast.success(fetcher.data.message);
    }
  }, [fetcher.state, fetcher.data]);

  function submit(intent: "retry" | "discard") {
    fetcher.submit({ intent, rowId: String(problem.id) }, { method: "post" });
  }

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-semibold">
              {problem.operation}
              {problem.workflow && ` · ${problem.workflow}`}
            </p>
            <p className="text-sm text-muted-foreground">
              Row {problem.id} · created{" "}
              {new Date(problem.createdAt).toLocaleString()}
            </p>
          </div>
          <span
            className={
              problem.status === "failed"
                ? "inline-flex items-center gap-1 rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300"
                : "inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
            }
          >
            <AlertTriangle className="size-3" />
            {problem.status === "failed" ? "Failed" : "Stuck"}
          </span>
        </div>

        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-muted-foreground">Lane</dt>
            <dd className="font-medium">{problem.lane ?? "None"}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Attempts</dt>
            <dd className="font-medium">{problem.attempts}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Age</dt>
            <dd className="font-medium">{formatAge(problem.ageMs)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">
              {problem.status === "failed" ? "Failed" : "Next attempt"}
            </dt>
            <dd className="font-medium">
              {problem.status === "failed"
                ? problem.failedAt &&
                  new Date(problem.failedAt).toLocaleString()
                : problem.nextAttemptAt
                  ? new Date(problem.nextAttemptAt).toLocaleString()
                  : "Waiting on its lane"}
            </dd>
          </div>
        </dl>

        <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
          {problem.lastError ?? "No error recorded yet."}
        </pre>

        <div className="flex gap-2 border-t pt-4">
          <Button
            size="sm"
            onClick={() => submit("retry")}
            disabled={isSubmitting}
          >
            Retry
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => submit("discard")}
            disabled={isSubmitting}
          >
            Discard
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let title = "Something went wrong";
  let message = "An unexpected error occurred.";

  if (isRouteErrorResponse(error)) {
    if (error.status === 401) {
      title = "Sign in required";
      message =
        typeof error.data === "string"
          ? error.data
          : "Please select a user from the DevUI panel.";
    } else if (error.status === 403) {
      title = "Access denied";
      message =
        typeof error.data === "string"
          ? error.data
          : "You don't have permission to access this page.";
    } else {
      title = `Error ${error.status}`;
      message = typeof error.data === "string" ? error.data : error.statusText;
    }
  }

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <div className="text-center">
        <AlertTriangle className="mx-auto mb-4 size-12 text-muted-foreground" />
        <h1 className="mb-2 text-2xl font-bold">{title}</h1>
        <p className="mb-6 text-muted-foreground">{message}</p>
        <div className="flex items-center justify-center gap-3">
          <Link to="/admin/notifications">
            <Button>Back to the outbox</Button>
          </Link>
        </div>
      </div>
    </div>
  );
}
