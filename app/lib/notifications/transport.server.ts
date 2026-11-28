import Knock, { APIError } from "@knocklabs/node";
import type { WorkflowKey } from "./catalogue";
import type { KnockConfig } from "./config.server";

// ─── The Knock transport ───
// The notifications module's only outbound dependency. Two implementations:
// `knockTransport` (the real API) and the strict in-memory fake in
// fake-knock.server.ts. The drainer is the only caller.
//
// Each Knock operation the spec needs becomes one method here, added by the
// ticket that first needs it: trigger, cancel, bulk archive of Unread and bulk
// read (now), then list Unread messages, archive by message ids, and get/set
// preferences.
// Add the method to the interface, to `knockTransport` and to the fake.

/** A recipient or actor, identified inline on the call. */
export type KnockUser = { id: string; name: string; email?: string };

export type TriggerRequest = {
  workflow: WorkflowKey;
  recipients: KnockUser[];
  actor: KnockUser | null;
  data: Record<string, unknown>;
  cancellationKey: string | null;
  /** `outbox-<rowId>`, so a resend within 24 h is replayed, not duplicated. */
  idempotencyKey: string;
};

export type TriggerResult = { workflowRunId: string };

export type CancelRequest = {
  workflow: WorkflowKey;
  cancellationKey: string;
  /** Recipient ids to cancel for, or null to cancel for everyone on the key. */
  recipients: string[] | null;
};

/**
 * Archives every recipient's **Unread** feed messages whose trigger data
 * matches every pair in `triggerData`, from one workflow or (null) from all.
 * Read messages stay in Inbox history, and filtering on Unread makes a repeat
 * harmless. Knock runs it asynchronously.
 */
export type BulkArchiveRequest = {
  workflow: WorkflowKey | null;
  /** Flat id filters, e.g. `{ reply_id: "42" }`. Must not be empty. */
  triggerData: Record<string, string>;
};

/**
 * Marks one recipient's **Unread** feed messages read (and seen, since a read
 * Notification is always seen), from some workflows or (null) from all, that
 * Knock inserted before `olderThan`. Mark all read sends this. Knock runs it
 * asynchronously.
 */
export type BulkReadRequest = {
  recipientId: string;
  /** Workflow keys; null covers every workflow. Must not be empty. */
  workflows: WorkflowKey[] | null;
  /** Exclusive, and Knock compares whole seconds: always a whole second. */
  olderThan: string;
};

export interface KnockTransport {
  trigger(request: TriggerRequest): Promise<TriggerResult>;
  /**
   * Cancels runs still paused on `cancellationKey`. Knock answers 204 once the
   * cancel is enqueued. A 404 (the run is already gone) is thrown as usual,
   * and the drainer counts it as success.
   */
  cancel(request: CancelRequest): Promise<void>;
  /** Archives Unread messages by workflow and trigger data. */
  bulkArchive(request: BulkArchiveRequest): Promise<void>;
  /** Mark all read: one recipient's Unread messages, up to a cutoff. */
  bulkRead(request: BulkReadRequest): Promise<void>;
}

/**
 * A failed Knock call. `status` is undefined for a network failure or timeout.
 * `code` is Knock's error code (branch on it, never on the message).
 */
export class KnockApiError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    options: { status?: number; code?: string; retryAfterMs?: number } = {}
  ) {
    super(message);
    this.name = "KnockApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
  }
}

function retryAfterMs(headers: Headers | undefined): number | undefined {
  const value = headers?.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function errorCode(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "code" in body) {
    return typeof body.code === "string" ? body.code : undefined;
  }
  return undefined;
}

function toKnockApiError(error: unknown): unknown {
  if (!(error instanceof APIError)) return error;
  return new KnockApiError(error.message, {
    status: error.status,
    code: errorCode(error.error),
    retryAfterMs: retryAfterMs(error.headers),
  });
}

export function knockTransport(config: KnockConfig): KnockTransport {
  // The outbox does its own retrying, so the SDK must not retry as well.
  const knock = new Knock({ apiKey: config.secretKey, maxRetries: 0 });

  return {
    async trigger(request) {
      try {
        const response = await knock.workflows.trigger(
          request.workflow,
          {
            recipients: request.recipients,
            actor: request.actor,
            data: request.data,
            cancellation_key: request.cancellationKey,
          },
          { idempotencyKey: request.idempotencyKey }
        );
        return { workflowRunId: response.workflow_run_id };
      } catch (error) {
        throw toKnockApiError(error);
      }
    },

    async cancel(request) {
      try {
        await knock.workflows.cancel(request.workflow, {
          cancellation_key: request.cancellationKey,
          recipients: request.recipients,
        });
      } catch (error) {
        throw toKnockApiError(error);
      }
    },

    async bulkArchive(request) {
      // An empty filter would archive every Unread message on the channel.
      if (Object.keys(request.triggerData).length === 0) {
        throw new Error("bulkArchive needs at least one trigger-data filter");
      }
      try {
        await knock.channels.bulk.updateMessageStatus(
          config.feedChannelId,
          "archive",
          {
            engagement_status: "unread",
            trigger_data: JSON.stringify(request.triggerData),
            ...(request.workflow ? { workflows: [request.workflow] } : {}),
          }
        );
      } catch (error) {
        throw toKnockApiError(error);
      }
    },

    async bulkRead(request) {
      // An empty list would be no filter: every workflow's messages.
      if (request.workflows?.length === 0) {
        throw new Error(
          "bulkRead needs at least one workflow, or null for all"
        );
      }
      const filters = {
        recipient_ids: [request.recipientId],
        older_than: request.olderThan,
        ...(request.workflows ? { workflows: request.workflows } : {}),
      };
      try {
        // Bulk operations run asynchronously and in no set order, so each
        // filter must still match after the other has run: seen takes the
        // Unseen ones, read the Unread ones.
        await knock.channels.bulk.updateMessageStatus(
          config.feedChannelId,
          "seen",
          { ...filters, engagement_status: "unseen" }
        );
        await knock.channels.bulk.updateMessageStatus(
          config.feedChannelId,
          "read",
          { ...filters, engagement_status: "unread" }
        );
      } catch (error) {
        throw toKnockApiError(error);
      }
    },
  };
}
