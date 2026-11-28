import {
  isWorkflowKey,
  notificationCatalogue,
  type NotificationType,
} from "./catalogue";
import {
  KnockApiError,
  type BulkArchiveRequest,
  type KnockTransport,
  type TriggerRequest,
} from "./transport.server";

// ─── The strict in-memory Knock fake ───
// Used by every test, and in dev when no Knock keys are set. It records what
// Knock would have received, and it is strict: a trigger whose `data` fails
// its type's schema, or that lacks a required actor, is rejected with a 422
// and recorded in `rejected`, never in `triggers`. So a test that asserts on
// `triggers` also checks every payload. It can be scripted to fail.

export type FakeOperation = "trigger" | "bulkArchive";

export type FakeKnock = KnockTransport & {
  /** Accepted triggers, in the order Knock received them. Replays are not repeated. */
  readonly triggers: TriggerRequest[];
  /** Triggers the fake refused, with the reason. */
  readonly rejected: { request: TriggerRequest; reason: string }[];
  /** Bulk archives of Unread messages, in the order Knock received them. */
  readonly bulkArchives: BulkArchiveRequest[];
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
  const failures: Record<FakeOperation, KnockApiError[]> = {
    trigger: [],
    bulkArchive: [],
  };
  const runsByIdempotencyKey = new Map<string, string>();
  let nextRunId = 1;

  return {
    triggers,
    rejected,
    bulkArchives,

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
      return { workflowRunId };
    },

    async bulkArchive(request) {
      const failure = failures.bulkArchive.shift();
      if (failure) throw failure;
      bulkArchives.push(request);
    },
  };
}
