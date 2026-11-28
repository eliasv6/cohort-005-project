import { db } from "~/db";
import { loadKnockConfig } from "./notifications/config.server";
import { createFakeKnock } from "./notifications/fake-knock.server";
import { startDrainer } from "./notifications/outbox.server";
import {
  knockTransport,
  type KnockTransport,
} from "./notifications/transport.server";

// ─── Notifications ───
// The only code that creates Notifications or talks to Knock (ADR 0013).
// Server functions call an event function inside their transaction, with
// their clock. The event function writes outbox rows, and the drainer sends
// them to Knock after commit.

// Event functions, one per Cadence action.
export {
  commentSoftDeleted,
  questionPosted,
  replyPosted,
} from "./notifications/discussion.server";
export {
  announcedLessonDeleted,
  announcementSent,
  newMaterialRecipientIds,
} from "./notifications/new-material.server";
export {
  lessonCompleted,
  lessonsDeleted,
} from "./notifications/progress.server";
export {
  refundRequestApproved,
  refundRequestDeclined,
} from "./notifications/refunds.server";

// The catalogue: Cadence's contract with Knock.
export {
  notificationCatalogue,
  type InboxTab,
  type NotificationCategory,
  type TriggerData,
  type WorkflowKey,
} from "./notifications/catalogue";

// Route-facing functions, resolved for the session user.
export {
  signFeedToken,
  type FeedToken,
} from "./notifications/feed-token.server";
export {
  getNotificationPreferences,
  updateNotificationPreferences,
} from "./notifications/preferences.server";

// Delivery, and the seams tests use.
export { drainOutbox, type DrainResult } from "./notifications/outbox.server";
export {
  createFakeKnock,
  type FakeKnock,
} from "./notifications/fake-knock.server";
export {
  KnockApiError,
  type BulkArchiveRequest,
  type KnockCategoryPreferences,
  type KnockTransport,
  type TriggerRequest,
} from "./notifications/transport.server";
export {
  loadKnockConfig,
  type KnockConfig,
} from "./notifications/config.server";

/**
 * The transport for the client-facing routes that call Knock directly
 * (preferences): the real Knock client with keys, or null without, so the
 * route returns 204.
 */
export function clientRouteTransport(): KnockTransport | null {
  const config = loadKnockConfig();
  return config ? knockTransport(config) : null;
}

/**
 * Starts the drainer on the app database: the real Knock client with keys,
 * the in-memory fake without. Called once at server start; later calls do
 * nothing.
 */
export function startNotifications() {
  const config = loadKnockConfig();
  startDrainer({
    db,
    transport: config ? knockTransport(config) : createFakeKnock(),
  });
}
