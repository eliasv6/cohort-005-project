import type { Route } from "./+types/api.notifications.token";
import * as notifications from "~/lib/notifications.server";
import { getCurrentUserId } from "~/lib/session";

// GET /api/notifications/token: the session user's Knock feed token. Called
// only by the client's token keeper, never during SSR.
export async function loader({ request }: Route.LoaderArgs) {
  const userId = await getCurrentUserId(request);
  return notifications.signFeedToken(userId, notifications.loadKnockConfig());
}
