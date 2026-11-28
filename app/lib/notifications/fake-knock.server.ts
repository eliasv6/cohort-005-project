import {
  isWorkflowKey,
  notificationCatalogue,
  type NotificationType,
} from "./catalogue";
import {
  KnockApiError,
  type BulkArchiveRequest,
  type BulkReadRequest,
  type CancelRequest,
  type KnockCategoryPreferences,
  type KnockCategorySetting,
  type ArchiveMessagesRequest,
  type KnockTransport,
  type KnockUser,
  type ListUnreadMessagesRequest,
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
// A time-based nudge (Not started, Inactive) waits in its delay steps, as in
// Knock: it reaches the feed only when a test ends the delay with
// `endDelaysDueBy(at)`. Preferences are read then, not at trigger time
// (Knock re-reads them when a delay ends), and a cancelled run delivers
// nothing.
//
// Preferences are modelled at their most destructive: a write replaces the
// whole `categories` object. And a user Knock has never identified (no
// trigger, no identify) has no preference set: reading one returns null, and
// writing one is a 404. Neither is documented by Knock; the fake assumes the
// worst so the module can't rely on the kinder reading.

export type FakeOperation =
  | "trigger"
  | "cancel"
  | "bulkArchive"
  | "bulkRead"
  | "getCategoryPreferences"
  | "setCategoryPreferences"
  | "identifyUser"
  | "listUnreadMessages"
  | "archiveMessages";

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
  /** Accepted cancels, in the order Knock received them. */
  readonly cancels: CancelRequest[];
  /** Accepted bulk archives of Unread messages, in order. */
  readonly bulkArchives: BulkArchiveRequest[];
  /**
   * Accepted bulk reads (Mark all read), in order. Recorded only: the fake's
   * messages carry no insert time to compare with `olderThan`.
   */
  readonly bulkReads: BulkReadRequest[];
  /** Accepted preference writes: the full `categories` sent, in order. */
  readonly preferenceWrites: {
    userId: string;
    categories: KnockCategoryPreferences;
  }[];
  /** Users identified by `identifyUser`, in order (not inline identifies). */
  readonly identifies: KnockUser[];
  /** Listings of a recipient's Unread messages, in order. */
  readonly unreadListings: ListUnreadMessagesRequest[];
  /** Accepted archives by message id, in order. */
  readonly messageArchives: ArchiveMessagesRequest[];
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
   * Ends every delay step due at or before `at`, oldest first: each step of
   * a run that wasn't cancelled puts its message in the feed, if the
   * recipient's preferences allow it now.
   */
  endDelaysDueBy(at: Date): void;
  /**
   * Makes the next call to `operation` throw `error` instead (default: a 503).
   * Calls queue up: script several to fail several attempts in a row. Script
   * a 429 with `retryAfterMs`, a 4xx with Knock's `code` (for example 404
   * `workflow_missing`), or no `status` for a network failure.
   */
  failNext(operation: FakeOperation, error?: KnockApiError): void;
  /** Drops every scripted failure still queued: Knock has recovered. */
  clearFailures(): void;
};

/** A delay step of a time-based nudge run, waiting for its due time. */
type DelayedStep = {
  request: TriggerRequest;
  recipientId: string;
  dueAt: string;
  state: "waiting" | "ended" | "cancelled";
};

/**
 * The due times of a trigger's delay steps (a null step is skipped), or null
 * for a workflow with no delay.
 */
function delayDueTimes(request: TriggerRequest): string[] | null {
  const steps =
    request.workflow === "not-started"
      ? [request.data.due_at]
      : request.workflow === "inactive"
        ? [request.data.first_due_at, request.data.second_due_at]
        : null;
  if (steps === null) return null;
  return steps.filter((dueAt): dueAt is string => typeof dueAt === "string");
}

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
  const cancels: CancelRequest[] = [];
  const bulkArchives: BulkArchiveRequest[] = [];
  const bulkReads: BulkReadRequest[] = [];
  const messages: FakeMessage[] = [];
  const delayed: DelayedStep[] = [];
  const preferenceWrites: FakeKnock["preferenceWrites"] = [];
  const identifies: KnockUser[] = [];
  const unreadListings: ListUnreadMessagesRequest[] = [];
  const messageArchives: ArchiveMessagesRequest[] = [];
  const identified = new Set<string>();
  const preferences = new Map<string, KnockCategoryPreferences>();
  const failures: Record<FakeOperation, KnockApiError[]> = {
    trigger: [],
    cancel: [],
    bulkArchive: [],
    bulkRead: [],
    getCategoryPreferences: [],
    setCategoryPreferences: [],
    identifyUser: [],
    listUnreadMessages: [],
    archiveMessages: [],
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

  const deliver = (request: TriggerRequest, recipientId: string) => {
    const type: NotificationType = notificationCatalogue[request.workflow];
    if (!feedAllowed(recipientId, type)) return;
    messages.push({
      id: `fake-message-${nextMessageId++}`,
      workflow: request.workflow,
      recipientId,
      data: request.data,
      read: false,
      archived: false,
    });
  };

  return {
    triggers,
    rejected,
    cancels,
    bulkArchives,
    bulkReads,
    preferenceWrites,
    identifies,
    unreadListings,
    messageArchives,
    feed,

    seedPreferences(userId, categories) {
      identified.add(userId);
      preferences.set(userId, structuredClone(categories));
    },

    readFeed(recipientId) {
      for (const message of feed(recipientId)) message.read = true;
    },

    endDelaysDueBy(at) {
      const due = delayed
        .filter(
          (step) =>
            step.state === "waiting" && Date.parse(step.dueAt) <= at.getTime()
        )
        .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
      for (const step of due) {
        step.state = "ended";
        deliver(step.request, step.recipientId);
      }
    },

    failNext(operation, error) {
      failures[operation].push(
        error ??
          new KnockApiError("Scripted failure: service unavailable", {
            status: 503,
          })
      );
    },

    clearFailures() {
      for (const queue of Object.values(failures)) queue.length = 0;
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
      const dueTimes = delayDueTimes(request);
      for (const recipient of request.recipients) {
        if (dueTimes === null) deliver(request, recipient.id);
        else {
          for (const dueAt of dueTimes) {
            delayed.push({
              request,
              recipientId: recipient.id,
              dueAt,
              state: "waiting",
            });
          }
        }
      }
      return { workflowRunId };
    },

    async cancel(request) {
      const failure = failures.cancel.shift();
      if (failure) throw failure;

      if (!isWorkflowKey(request.workflow)) {
        throw new KnockApiError(
          `Fake Knock rejected the cancel: no workflow "${request.workflow}"`,
          { status: 404, code: "workflow_missing" }
        );
      }
      if (request.cancellationKey === "") {
        throw new KnockApiError(
          "Fake Knock rejected the cancel: empty cancellation key",
          { status: 422, code: "invalid_params" }
        );
      }
      cancels.push(request);
      // Only a run still waiting in a delay can be cancelled.
      for (const step of delayed) {
        if (
          step.state === "waiting" &&
          step.request.workflow === request.workflow &&
          step.request.cancellationKey === request.cancellationKey &&
          (request.recipients === null ||
            request.recipients.includes(step.recipientId))
        ) {
          step.state = "cancelled";
        }
      }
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
          (request.workflow === null ||
            message.workflow === request.workflow) &&
          filters.every(([key, value]) => message.data[key] === value)
        ) {
          message.archived = true;
        }
      }
    },

    async bulkRead(request) {
      const failure = failures.bulkRead.shift();
      if (failure) throw failure;

      const refuse = (reason: string) =>
        new KnockApiError(`Fake Knock refused a bulk read: ${reason}`, {
          status: 422,
          code: "invalid_params",
        });
      if (request.workflows?.length === 0) {
        throw refuse("an empty workflow list would read every workflow");
      }
      const unknown = request.workflows?.find((key) => !isWorkflowKey(key));
      if (unknown) throw refuse(`no catalogue entry for "${unknown}"`);
      // Knock compares whole seconds, so a cutoff with a fraction is a bug.
      const cutoff = Date.parse(request.olderThan);
      if (Number.isNaN(cutoff) || cutoff % 1000 !== 0) {
        throw refuse(
          `older_than must be a whole second, got ${request.olderThan}`
        );
      }

      bulkReads.push(request);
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

    async listUnreadMessages(request) {
      const failure = failures.listUnreadMessages.shift();
      if (failure) throw failure;

      unreadListings.push(request);
      const filters = Object.entries(request.triggerData);
      return messages
        .filter(
          (message) =>
            message.recipientId === request.recipientId &&
            message.workflow === request.workflow &&
            !message.read &&
            !message.archived &&
            filters.every(([key, value]) => message.data[key] === value)
        )
        .map((message) => message.id)
        .reverse();
    },

    async archiveMessages(request) {
      const failure = failures.archiveMessages.shift();
      if (failure) throw failure;

      if (request.messageIds.length === 0) {
        throw new KnockApiError(
          "Fake Knock refused an archive with no message ids",
          { status: 422, code: "invalid_params" }
        );
      }
      messageArchives.push(request);
      const ids = new Set(request.messageIds);
      for (const message of messages) {
        if (ids.has(message.id)) message.archived = true;
      }
    },
  };
}
