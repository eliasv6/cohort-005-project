import { data } from "react-router";
import type { Route } from "./+types/api.notifications.read-all";
import * as notifications from "~/lib/notifications.server";
import { getCurrentUserId } from "~/lib/session";

// POST /api/notifications/read-all { tab, before }: Mark all read for the
// session user's current Inbox tab. Called only by the Inbox.
export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    throw data("Method not allowed.", { status: 405 });
  }
  const userId = await getCurrentUserId(request);
  const body: unknown = await request.json().catch(() => null);
  return notifications.markTabRead(
    userId,
    notifications.configuredTransport(),
    body
  );
}
