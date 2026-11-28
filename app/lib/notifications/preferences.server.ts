import { eq } from "drizzle-orm";
import { data } from "react-router";
import { UserRole, users } from "~/db/schema";
import type { Queryable } from "~/db/types";
import type { NotificationCategory } from "./catalogue";
import {
  courseMotivationMuted,
  courseMotivationUnmuted,
  mutedCourses,
} from "./nudges.server";
import {
  mutableCategories,
  notificationPreferencesSchema,
  preferenceUpdateSchema,
  type NotificationPreferences,
  type PreferenceRole,
} from "./preferences";
import {
  KnockApiError,
  type KnockCategoryPreferences,
  type KnockCategorySetting,
  type KnockTransport,
} from "./transport.server";

// ─── Preferences ───
// GET and PUT /api/notifications/preferences, resolved for the session user.
//
// Category mutes live in the user's Knock `default` preference set, scoped to
// the in-app feed channel type, so email in round two adds an `email` key
// beside it: `categories.<category>.channel_types.in_app_feed`. Plain `false`
// is never written. They go straight to Knock, not through the outbox.
//
// A write never wipes the other categories: it reads the stored categories,
// changes one channel type of one category, and writes the whole object back
// with Knock's `merge` strategy. Writes for one user run one at a time, so two
// quick switches can't each write back a copy missing the other's change.
//
// Per-course Motivation mutes live in Cadence, on the Enrollment, and are
// listed as `courses` on every response. A `kind: "course"` update writes the
// flag and enqueues its cancels and re-arms through the outbox, on the
// Enrollment's lane, in one transaction. It reads the categories from Knock
// first, so a Knock failure writes nothing.

const NO_STORE = { "Cache-Control": "no-store" };

type Recipient = { id: number; name: string; email: string; role: PreferenceRole };

/** The session user, or a thrown 401/404/403. Platform Admins have no Notifications. */
function resolveRecipient(db: Queryable, userId: number): Recipient {
  const user = db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
    })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!user) throw data("User not found.", { status: 404, headers: NO_STORE });
  if (user.role === UserRole.Admin) {
    throw data("Platform Admins have no Notification preferences.", {
      status: 403,
      headers: NO_STORE,
    });
  }
  return {
    ...user,
    role: user.role === UserRole.Instructor ? "instructor" : "student",
  };
}

function isFeedMuted(setting: KnockCategorySetting | undefined): boolean {
  if (setting === undefined) return false;
  if (typeof setting === "boolean") return !setting;
  return setting.channel_types?.in_app_feed === false;
}

/** The category with its in-app feed switched, keeping its other settings. */
function withFeed(
  setting: KnockCategorySetting | undefined,
  enabled: boolean
): KnockCategorySetting {
  const settings = typeof setting === "object" ? setting : {};
  return {
    ...settings,
    channel_types: { ...settings.channel_types, in_app_feed: enabled },
  };
}

function respond(
  db: Queryable,
  recipient: Recipient,
  categories: KnockCategoryPreferences
): Response {
  const body: NotificationPreferences = notificationPreferencesSchema.parse({
    categories: mutableCategories[recipient.role].map((category) => ({
      category,
      muted: isFeedMuted(categories[category]),
    })),
    courses: mutedCourses(db, recipient.id),
  });
  return Response.json(body, { headers: NO_STORE });
}

/** A failed Knock call becomes a 502, so the card shows its error or rolls back. */
async function callKnock<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof KnockApiError) {
      throw data("Couldn't reach Knock. Try again.", {
        status: 502,
        headers: NO_STORE,
      });
    }
    throw error;
  }
}

const writeQueues = new Map<number, Promise<unknown>>();

/** Runs `work` after every earlier preference write for this user settles. */
function oneAtATime<T>(userId: number, work: () => Promise<T>): Promise<T> {
  const next = (writeQueues.get(userId) ?? Promise.resolve()).then(work, work);
  writeQueues.set(userId, next);
  const forget = () => {
    if (writeQueues.get(userId) === next) writeQueues.delete(userId);
  };
  next.then(forget, forget);
  return next;
}

/**
 * GET: the session user's mutes, one switch per category their role can mute:
 * 200 `NotificationPreferences`, 204 when Knock is not configured, and a
 * thrown 401 without a session user.
 */
export async function getNotificationPreferences(
  db: Queryable,
  userId: number | null,
  transport: KnockTransport | null
): Promise<Response> {
  if (userId === null) {
    throw data("Select a user from the DevUI panel.", {
      status: 401,
      headers: NO_STORE,
    });
  }
  if (!transport) return new Response(null, { status: 204, headers: NO_STORE });

  const recipient = resolveRecipient(db, userId);
  // A user Knock has never identified has nothing muted.
  const categories =
    (await callKnock(() =>
      transport.getCategoryPreferences(String(recipient.id))
    )) ?? {};
  return respond(db, recipient, categories);
}

/**
 * PUT: mutes or unmutes one category, or Your progress for one course, for
 * the session user and returns every switch as stored. A thrown 400 for a
 * body that isn't a `PreferenceUpdate`, names a category the user's role
 * can't mute, or a course the user has no Enrollment on; otherwise as the
 * GET. `now` is the course mute's clock.
 */
export async function updateNotificationPreferences(
  db: Queryable,
  userId: number | null,
  body: unknown,
  transport: KnockTransport | null,
  now: Date = new Date()
): Promise<Response> {
  if (userId === null) {
    throw data("Select a user from the DevUI panel.", {
      status: 401,
      headers: NO_STORE,
    });
  }
  if (!transport) return new Response(null, { status: 204, headers: NO_STORE });

  const recipient = resolveRecipient(db, userId);
  const parsed = preferenceUpdateSchema.safeParse(body);
  if (!parsed.success) {
    throw data("Invalid preference update.", { status: 400, headers: NO_STORE });
  }
  const update = parsed.data;

  if (update.kind === "course") {
    // Any non-admin with an Enrollment can mute a course, Instructors too.
    const categories =
      (await callKnock(() =>
        transport.getCategoryPreferences(String(recipient.id))
      )) ?? {};
    const input = { userId: recipient.id, courseId: update.courseId };
    const enrolled = db.transaction((tx) =>
      update.muted
        ? courseMotivationMuted(tx, now, input)
        : courseMotivationUnmuted(tx, now, input)
    );
    if (enrolled === 0) {
      throw data("You have no Enrollment on this course.", {
        status: 400,
        headers: NO_STORE,
      });
    }
    return respond(db, recipient, categories);
  }

  const allowed: readonly NotificationCategory[] =
    mutableCategories[recipient.role];
  if (!allowed.includes(update.category)) {
    throw data(`A ${recipient.role} can't mute ${update.category}.`, {
      status: 400,
      headers: NO_STORE,
    });
  }

  const knockId = String(recipient.id);
  const stored = await oneAtATime(recipient.id, () =>
    callKnock(async () => {
      const current = await transport.getCategoryPreferences(knockId);
      if (current === null) {
        await transport.identifyUser({
          id: knockId,
          name: recipient.name,
          email: recipient.email,
        });
      }
      const categories = current ?? {};
      return transport.setCategoryPreferences(knockId, {
        ...categories,
        [update.category]: withFeed(
          categories[update.category],
          !update.muted
        ),
      });
    })
  );
  return respond(db, recipient, stored);
}
