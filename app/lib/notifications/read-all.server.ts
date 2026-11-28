import { data } from "react-router";
import { z } from "zod";
import { inboxFilters, workflowsForTab } from "./catalogue";
import { forSessionUser } from "./session-route.server";
import { KnockApiError, type KnockTransport } from "./transport.server";

// ─── Mark all read ───
// POST /api/notifications/read-all { tab, before }. Marks the session user's
// Unread Notifications in one Inbox tab read, including ones the Inbox hasn't
// loaded, through Knock's channel bulk read with the secret key. The browser
// never calls the SDK's markAllAsRead(), whose scope ignores the tab.

const readAllBody = z
  .object({
    tab: z.enum(inboxFilters),
    /** The newest loaded item's `inserted_at`, as Knock sent it. */
    before: z.string().datetime({ offset: true }),
  })
  .strict();

/**
 * Knock's `older_than` is exclusive and compares whole seconds, so the cutoff
 * is the next whole second after `insertedAt`, even when that is already a
 * whole second. Anything Knock inserts later in that same second is read too
 * (accepted); anything after it stays Unread.
 */
export function readAllCutoff(insertedAt: string): string {
  const ms = Date.parse(insertedAt);
  return new Date(Math.floor(ms / 1000) * 1000 + 1000).toISOString();
}

/**
 * Marks one tab read for the session user: 202 once Knock has queued it, 204
 * when Knock is not configured (`transport` null), and a thrown 401 without a
 * session user, 400 for a bad body, 502 when Knock fails.
 */
export function markTabRead(
  userId: number | null,
  transport: KnockTransport | null,
  body: unknown
): Promise<Response> {
  return forSessionUser(userId, transport, async (userId, transport) => {
    const parsed = readAllBody.safeParse(body);
    if (!parsed.success) throw data("Invalid request.", { status: 400 });
    const { tab, before } = parsed.data;

    const workflows = workflowsForTab(tab);
    // A tab whose types haven't shipped has nothing to read. An empty filter
    // would read every workflow instead.
    if (workflows?.length === 0) return new Response(null, { status: 202 });

    try {
      await transport.bulkRead({
        recipientId: String(userId),
        workflows,
        olderThan: readAllCutoff(before),
      });
    } catch (error) {
      if (error instanceof KnockApiError) {
        throw data("Couldn't mark these read.", { status: 502 });
      }
      throw error;
    }
    return new Response(null, { status: 202 });
  });
}
