import Knock, { APIError } from "@knocklabs/node";
import type { WorkflowKey } from "./catalogue";
import type { KnockConfig } from "./config.server";

// ─── The Knock transport ───
// The notifications module's only outbound dependency. Two implementations:
// `knockTransport` (the real API) and the strict in-memory fake in
// fake-knock.server.ts. The drainer is the only caller.
//
// Each Knock operation the spec needs becomes one method here, added by the
// ticket that first needs it: trigger, bulk archive of Unread, category
// preferences and identify (now), then cancel, list Unread messages, archive
// by message ids and bulk read.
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

/** One category's setting: plain on/off, or per channel type (`in_app_feed`, later `email`). */
export type KnockCategorySetting = NonNullable<
  Knock.UserSetPreferencesParams["categories"]
>[string];

/** The `categories` of a user's `default` preference set, keyed by category. */
export type KnockCategoryPreferences = Record<string, KnockCategorySetting>;

/** The preference set Cadence reads and writes. Per-tenant sets are unused. */
const PREFERENCE_SET = "default";

export interface KnockTransport {
  trigger(request: TriggerRequest): Promise<TriggerResult>;
  bulkArchive(request: BulkArchiveRequest): Promise<void>;
  /**
   * The categories of the user's `default` preference set (`{}` when none are
   * set), or null when Knock has never identified the user.
   */
  getCategoryPreferences(userId: string): Promise<KnockCategoryPreferences | null>;
  /**
   * Replaces the `categories` of the user's `default` set with `categories`,
   * keeping the set's other keys, and returns the categories Knock stored.
   * Send every category, not only the changed one: Knock doesn't document
   * whether `merge` reaches inside `categories`, so a partial object could
   * wipe the categories it leaves out.
   */
  setCategoryPreferences(
    userId: string,
    categories: KnockCategoryPreferences
  ): Promise<KnockCategoryPreferences>;
  /** Creates or updates the user in Knock, as an inline identify on a trigger does. */
  identifyUser(user: KnockUser): Promise<void>;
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

    async getCategoryPreferences(userId) {
      try {
        const set = await knock.users.getPreferences(userId, PREFERENCE_SET);
        return set.categories ?? {};
      } catch (error) {
        if (error instanceof APIError && error.status === 404) return null;
        throw toKnockApiError(error);
      }
    },

    async setCategoryPreferences(userId, categories) {
      try {
        const set = await knock.users.setPreferences(userId, PREFERENCE_SET, {
          // The default, "replace", would wipe the set's other keys.
          __persistence_strategy__: "merge",
          categories,
        });
        return set.categories ?? {};
      } catch (error) {
        throw toKnockApiError(error);
      }
    },

    async identifyUser(user) {
      try {
        await knock.users.update(user.id, {
          name: user.name,
          ...(user.email ? { email: user.email } : {}),
        });
      } catch (error) {
        throw toKnockApiError(error);
      }
    },
  };
}
