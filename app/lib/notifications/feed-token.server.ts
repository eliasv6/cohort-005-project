import { signUserToken } from "@knocklabs/node";
import { data } from "react-router";
import type { KnockConfig } from "./config.server";

// ─── Feed token ───
// GET /api/notifications/token. Enhanced security is on, so the browser reads
// its Knock feed with a short-lived RS256 user token signed here. Only the
// token leaves the server; the secret and signing keys never do. No loader
// calls this: the client's token keeper fetches it after hydration.

const TOKEN_LIFETIME_SECONDS = 60 * 60;

const NO_STORE = { "Cache-Control": "no-store" };

export type FeedToken = { userId: string; token: string };

/**
 * The session user's feed token: 200 `{ userId, token }`, 204 when Knock is
 * not configured, and a thrown 401 when there is no session user.
 */
export async function signFeedToken(
  userId: number | null,
  config: KnockConfig | null
): Promise<Response> {
  if (userId === null) {
    throw data("Select a user from the DevUI panel.", {
      status: 401,
      headers: NO_STORE,
    });
  }
  if (!config) return new Response(null, { status: 204, headers: NO_STORE });

  const body: FeedToken = {
    userId: String(userId),
    token: await signUserToken(String(userId), {
      signingKey: config.signingKey,
      expiresInSeconds: TOKEN_LIFETIME_SECONDS,
    }),
  };
  return Response.json(body, { headers: NO_STORE });
}
