import { data } from "react-router";
import type { Route } from "./+types/api.notifications.preferences";
import { db } from "~/db";
import * as notifications from "~/lib/notifications.server";
import { getCurrentUserId } from "~/lib/session";

// GET and PUT /api/notifications/preferences: the session user's Notification
// mutes, for the settings card. Knock is called here with the secret key, so
// the browser never calls setPreferences.

export async function loader({ request }: Route.LoaderArgs) {
  const userId = await getCurrentUserId(request);
  return notifications.getNotificationPreferences(
    db,
    userId,
    notifications.clientRouteTransport()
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
    notifications.clientRouteTransport()
  );
}
