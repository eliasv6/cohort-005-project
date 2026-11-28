import { data } from "react-router";
import type { Route } from "./+types/api.notifications.preferences";
import { db } from "~/db";
import * as notifications from "~/lib/notifications.server";
import { getCurrentUserId } from "~/lib/session";

// GET and PUT /api/notifications/preferences: the session user's Notification
// mutes (categories, and Your progress per course), for the settings card and
// the Inbox's "Mute this course". Knock is called here with the secret key, so
// the browser never calls setPreferences.

export async function loader({ request }: Route.LoaderArgs) {
  const userId = await getCurrentUserId(request);
  return notifications.getNotificationPreferences(
    db,
    userId,
    notifications.configuredTransport()
  );
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "PUT") {
    throw data("Use GET or PUT.", {
      status: 405,
      headers: { Allow: "GET, PUT" },
    });
  }
  const userId = await getCurrentUserId(request);
  // The module validates the body; a body that isn't JSON fails as null.
  const body: unknown = await request.json().catch(() => null);
  return notifications.updateNotificationPreferences(
    db,
    userId,
    body,
    notifications.configuredTransport(),
    new Date()
  );
}
