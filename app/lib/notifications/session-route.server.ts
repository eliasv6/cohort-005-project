import { data } from "react-router";

// ─── The guard every client-facing notifications route shares ───
// The token, read-all and preferences routes all answer for the session user,
// and all work without Knock keys: a thrown 401 without a session user, then
// 204 when Knock is not configured. Responses are never cached.

export const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Runs `handle` for the session user with Knock's config or transport. A
 * thrown 401 when there is no session user, and 204 when `knock` is null
 * (Knock is not configured).
 */
export async function forSessionUser<K>(
  userId: number | null,
  knock: K | null,
  handle: (userId: number, knock: K) => Promise<Response>
): Promise<Response> {
  if (userId === null) {
    throw data("Select a user from the DevUI panel.", {
      status: 401,
      headers: NO_STORE,
    });
  }
  if (knock === null) {
    return new Response(null, { status: 204, headers: NO_STORE });
  }
  return handle(userId, knock);
}
