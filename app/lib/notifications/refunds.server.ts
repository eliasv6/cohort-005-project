import { eq } from "drizzle-orm";
import { courses, purchases, refunds, RefundStatus } from "~/db/schema";
import type { Queryable } from "~/db/types";
import type { TriggerData } from "./catalogue";
import { enqueueTrigger } from "./outbox.server";

// ─── Refund events ───
// One function per Cadence action, each called by the server function that
// performs it, inside its transaction, after the decision is written.

type PurchaseKind = TriggerData<"refund-request-decided">["purchase_kind"];

function getDecidedRefundRequest(tx: Queryable, refundRequestId: number) {
  return tx
    .select({
      status: refunds.status,
      deciderId: refunds.resolvedByUserId,
      buyerId: purchases.userId,
      courseId: courses.id,
      courseTitle: courses.title,
      courseSlug: courses.slug,
    })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .where(eq(refunds.id, refundRequestId))
    .get();
}

/** Where a decided Refund Request's Notification leads the buyer. */
function decisionUrl(
  decision: RefundStatus.Approved | RefundStatus.Declined,
  purchaseKind: PurchaseKind,
  courseSlug: string
) {
  if (decision === RefundStatus.Declined) return `/courses/${courseSlug}`;
  return purchaseKind === "team_licence" ? "/team" : "/dashboard";
}

/**
 * Sends Refund decided (type 4) to the buyer: the Student for an Individual
 * Purchase, the Team Admin for a Team Licence. A Platform Admin deciding
 * their own Refund Request isn't told about it.
 */
function refundRequestDecided(
  tx: Queryable,
  now: Date,
  decision: RefundStatus.Approved | RefundStatus.Declined,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  const request = getDecidedRefundRequest(tx, input.refundRequestId);
  if (!request) throw new Error("Refund request not found");
  if (request.status !== decision) {
    throw new Error(
      `The refund request is ${request.status}, not ${decision}`
    );
  }
  if (request.deciderId === request.buyerId) return;

  enqueueTrigger(tx, now, {
    workflow: "refund-request-decided",
    recipientIds: [request.buyerId],
    actorId: null,
    data: {
      url: decisionUrl(decision, input.purchaseKind, request.courseSlug),
      course_id: String(request.courseId),
      course_title: request.courseTitle,
      decision,
      purchase_kind: input.purchaseKind,
    },
  });
}

/** Refund Request approved: tells the buyer. */
export function refundRequestApproved(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  refundRequestDecided(tx, now, RefundStatus.Approved, input);
}

/** Refund Request declined: tells the buyer. */
export function refundRequestDeclined(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  refundRequestDecided(tx, now, RefundStatus.Declined, input);
}
