import {
  isWorkflowKey,
  notificationCatalogue,
  type NotificationType,
} from "./catalogue";
import {
  KnockApiError,
  type ArchiveMessagesRequest,
  type BulkArchiveRequest,
  type CancelRequest,
  type KnockTransport,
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
// recipient's feed, so tests can check what an archive leaves behind.

export type FakeOperation =
  | "trigger"
  | "cancel"
  | "bulkArchive"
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
  /** Listings of a recipient's Unread messages, in order. */
  readonly unreadListings: ListUnreadMessagesRequest[];
  /** Accepted archives by message id, in order. */
  readonly messageArchives: ArchiveMessagesRequest[];
  /** A recipient's messages that aren't archived, oldest first. */
  feed(recipientId: string): FakeMessage[];
  /** Marks every message in a recipient's feed read, as the Inbox would. */
  readFeed(recipientId: string): void;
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
  const unreadListings: ListUnreadMessagesRequest[] = [];
  const messageArchives: ArchiveMessagesRequest[] = [];
  const messages: FakeMessage[] = [];
  const failures: Record<FakeOperation, KnockApiError[]> = {
    trigger: [],
    cancel: [],
    bulkArchive: [],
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

  return {
    triggers,
    rejected,
    cancels,
    bulkArchives,
    unreadListings,
    messageArchives,
    feed,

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
      for (const recipient of request.recipients) {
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
