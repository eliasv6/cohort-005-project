import {
  isWorkflowKey,
  notificationCatalogue,
  type NotificationType,
} from "./catalogue";
import {
  KnockApiError,
  type BulkArchiveRequest,
  type BulkReadRequest,
  type KnockTransport,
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

export type FakeOperation = "trigger" | "bulkArchive" | "bulkRead";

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
  /**
   * Accepted bulk reads (Mark all read), in order. Recorded only: the fake's
   * messages carry no insert time to compare with `olderThan`.
   */
  readonly bulkReads: BulkReadRequest[];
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
  const bulkReads: BulkReadRequest[] = [];
  const messages: FakeMessage[] = [];
  const failures: Record<FakeOperation, KnockApiError[]> = {
    trigger: [],
    bulkArchive: [],
    bulkRead: [],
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
    bulkArchives,
    bulkReads,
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
  };
}
