import {
  isWorkflowKey,
  notificationCatalogue,
  type NotificationType,
} from "./catalogue";
import {
  KnockApiError,
  type BulkArchiveRequest,
  type KnockCategoryPreferences,
  type KnockCategorySetting,
  type KnockTransport,
  type KnockUser,
  type TriggerRequest,
} from "./transport.server";

// ─── The strict in-memory Knock fake ───
// Used by every test, and in dev when no Knock keys are set. It records what
// Knock would have received, and it is strict: a trigger whose `data` fails
// its type's schema, or that lacks a required actor, is rejected with a 422
// and recorded in `rejected`, never in `triggers`. So a test that asserts on
// `triggers` also checks every payload. It can be scripted to fail.
//
// It also keeps a small feed: each accepted trigger puts one message in each
// recipient's feed, so tests can check what an archive leaves behind. A
// recipient who muted the type's category for the in-app feed gets no
// message, unless the type overrides preferences.
//
// Preferences are modelled at their most destructive: a write replaces the
// whole `categories` object. And a user Knock has never identified (no
// trigger, no identify) has no preference set: reading one returns null, and
// writing one is a 404. Neither is documented by Knock; the fake assumes the
// worst so the module can't rely on the kinder reading.

export type FakeOperation =
  | "trigger"
  | "bulkArchive"
  | "getCategoryPreferences"
  | "setCategoryPreferences"
  | "identifyUser";

/** One recipient's copy of a triggered Notification. */
export type FakeMessage = {
  id: string;
  workflow: TriggerRequest["workflow"];
  recipientId: string;
  data: Record<string, unknown>;
  read: boolean;
  archived: boolean;
};

export type FakeKnock = KnockTransport & {
  /** Accepted triggers, in the order Knock received them. Replays are not repeated. */
  readonly triggers: TriggerRequest[];
  /** Triggers the fake refused, with the reason. */
  readonly rejected: { request: TriggerRequest; reason: string }[];
  /** Accepted bulk archives of Unread messages, in order. */
  readonly bulkArchives: BulkArchiveRequest[];
  /** Accepted preference writes: the full `categories` sent, in order. */
  readonly preferenceWrites: {
    userId: string;
    categories: KnockCategoryPreferences;
  }[];
  /** Users identified by `identifyUser`, in order (not inline identifies). */
  readonly identifies: KnockUser[];
  /**
   * Sets a user's stored categories directly, as the Knock dashboard would,
   * and marks the user identified. Not recorded in `preferenceWrites`.
   */
  seedPreferences(userId: string, categories: KnockCategoryPreferences): void;
  /** A recipient's messages that aren't archived, oldest first. */
  feed(recipientId: string): FakeMessage[];
  /** Marks every message in a recipient's feed read, as the Inbox would. */
  readFeed(recipientId: string): void;
  /**
   * Makes the next call to `operation` throw `error` instead (default: a 503).
   * Calls queue up: script several to fail several attempts in a row.
   */
  failNext(operation: FakeOperation, error?: KnockApiError): void;
};

function validate(request: TriggerRequest): string | null {
  if (!isWorkflowKey(request.workflow)) {
    return `workflow_missing: no catalogue entry for "${request.workflow}"`;
  }
  const type: NotificationType = notificationCatalogue[request.workflow];

  if (request.recipients.length === 0 || request.recipients.length > 1000) {
    return `a trigger needs 1 to 1,000 recipients, got ${request.recipients.length}`;
  }
  if (type.actor === "required" && request.actor === null) {
    return `${request.workflow} needs an actor`;
  }
  if (type.actor === "none" && request.actor !== null) {
    return `${request.workflow} takes no actor`;
  }

  const parsed = type.data.safeParse(request.data);
  if (!parsed.success) {
    return `${request.workflow} data: ${parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
      .join("; ")}`;
  }
  return null;
}

export function createFakeKnock(): FakeKnock {
  const triggers: TriggerRequest[] = [];
  const rejected: FakeKnock["rejected"] = [];
  const bulkArchives: BulkArchiveRequest[] = [];
  const messages: FakeMessage[] = [];
  const preferenceWrites: FakeKnock["preferenceWrites"] = [];
  const identifies: KnockUser[] = [];
  const identified = new Set<string>();
  const preferences = new Map<string, KnockCategoryPreferences>();
  const failures: Record<FakeOperation, KnockApiError[]> = {
    trigger: [],
    bulkArchive: [],
    getCategoryPreferences: [],
    setCategoryPreferences: [],
    identifyUser: [],
  };
  const runsByIdempotencyKey = new Map<string, string>();
  let nextRunId = 1;
  let nextMessageId = 1;

  const feed = (recipientId: string) =>
    messages.filter(
      (message) => message.recipientId === recipientId && !message.archived
    );

  /** Knock's evaluation for the in-app feed: anything unset is on. */
  const feedAllowed = (recipientId: string, type: NotificationType) => {
    if (type.overridesPreferences) return true;
    const setting: KnockCategorySetting | undefined =
      preferences.get(recipientId)?.[type.category];
    if (setting === undefined) return true;
    if (typeof setting === "boolean") return setting;
    return setting.channel_types?.in_app_feed !== false;
  };

  return {
    triggers,
    rejected,
    bulkArchives,
    preferenceWrites,
    identifies,
    feed,

    seedPreferences(userId, categories) {
      identified.add(userId);
      preferences.set(userId, structuredClone(categories));
    },

    readFeed(recipientId) {
      for (const message of feed(recipientId)) message.read = true;
    },

    failNext(operation, error) {
      failures[operation].push(
        error ??
          new KnockApiError("Scripted failure: service unavailable", {
            status: 503,
          })
      );
    },

    async trigger(request) {
      const failure = failures.trigger.shift();
      if (failure) throw failure;

      // Knock replays a repeated Idempotency-Key within 24 h.
      const replayed = runsByIdempotencyKey.get(request.idempotencyKey);
      if (replayed) return { workflowRunId: replayed };

      const reason = validate(request);
      if (reason) {
        rejected.push({ request, reason });
        throw new KnockApiError(`Fake Knock rejected the trigger: ${reason}`, {
          status: 422,
          code: "invalid_params",
        });
      }

      const workflowRunId = `fake-run-${nextRunId++}`;
      runsByIdempotencyKey.set(request.idempotencyKey, workflowRunId);
      triggers.push(request);
      // Recipients and actor are identified inline before the run.
      for (const user of [...request.recipients, request.actor]) {
        if (user) identified.add(user.id);
      }
      const type: NotificationType = notificationCatalogue[request.workflow];
      for (const recipient of request.recipients) {
        if (!feedAllowed(recipient.id, type)) continue;
        messages.push({
          id: `fake-message-${nextMessageId++}`,
          workflow: request.workflow,
          recipientId: recipient.id,
          data: request.data,
          read: false,
          archived: false,
        });
      }
      return { workflowRunId };
    },

    async bulkArchive(request) {
      const failure = failures.bulkArchive.shift();
      if (failure) throw failure;

      const filters = Object.entries(request.triggerData);
      if (filters.length === 0) {
        throw new KnockApiError(
          "Fake Knock refused an archive with no trigger-data filter: it would archive every Unread message",
          { status: 422, code: "invalid_params" }
        );
      }

      bulkArchives.push(request);
      for (const message of messages) {
        if (
          !message.read &&
          !message.archived &&
          (request.workflow === null || message.workflow === request.workflow) &&
          filters.every(([key, value]) => message.data[key] === value)
        ) {
          message.archived = true;
        }
      }
    },

    async getCategoryPreferences(userId) {
      const failure = failures.getCategoryPreferences.shift();
      if (failure) throw failure;
      if (!identified.has(userId)) return null;
      return structuredClone(preferences.get(userId) ?? {});
    },

    async setCategoryPreferences(userId, categories) {
      const failure = failures.setCategoryPreferences.shift();
      if (failure) throw failure;
      if (!identified.has(userId)) {
        throw new KnockApiError(`Fake Knock has no user "${userId}"`, {
          status: 404,
          code: "resource_missing",
        });
      }
      preferenceWrites.push({ userId, categories: structuredClone(categories) });
      preferences.set(userId, structuredClone(categories));
      return structuredClone(categories);
    },

    async identifyUser(user) {
      const failure = failures.identifyUser.shift();
      if (failure) throw failure;
      identifies.push(user);
      identified.add(user.id);
    },
  };
}
