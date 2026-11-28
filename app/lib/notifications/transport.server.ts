import Knock, { APIError } from "@knocklabs/node";
import type { WorkflowKey } from "./catalogue";
import type { KnockConfig } from "./config.server";

// ─── The Knock transport ───
// The notifications module's only outbound dependency. Two implementations:
// `knockTransport` (the real API) and the strict in-memory fake in
// fake-knock.server.ts. The drainer is the only caller.
//
// Each Knock operation the spec needs becomes one method here, added by the
// ticket that first needs it: trigger, cancel, bulk archive of Unread, list
// Unread messages and archive by message ids (now), then bulk read and get/set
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
 * One recipient's **Unread** feed messages from one workflow whose trigger
 * data matches every pair in `triggerData`.
 */
export type ListUnreadMessagesRequest = {
  recipientId: string;
  workflow: WorkflowKey;
  /** Flat id filters, e.g. `{ course_id: "3" }`. */
  triggerData: Record<string, string>;
};

export type ArchiveMessagesRequest = {
  /** Knock message ids, from `listUnreadMessages`. Must not be empty. */
  messageIds: string[];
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
  /** The ids of a recipient's matching Unread messages, newest first. */
  listUnreadMessages(request: ListUnreadMessagesRequest): Promise<string[]>;
  /** Archives these exact messages. */
  archiveMessages(request: ArchiveMessagesRequest): Promise<void>;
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

    async listUnreadMessages(request) {
      try {
        const ids: string[] = [];
        // Iterating fetches every page, not just the first.
        for await (const message of knock.users.listMessages(
          request.recipientId,
          {
            source: request.workflow,
            engagement_status: ["unread"],
            trigger_data: JSON.stringify(request.triggerData),
            channel_id: config.feedChannelId,
            page_size: 50,
          }
        )) {
          ids.push(message.id);
        }
        return ids;
      } catch (error) {
        throw toKnockApiError(error);
      }
    },

    async archiveMessages(request) {
      if (request.messageIds.length === 0) {
        throw new Error("archiveMessages needs at least one message id");
      }
      try {
        await knock.messages.batch.archive({ message_ids: request.messageIds });
      } catch (error) {
        throw toKnockApiError(error);
      }
    },
  };
}
