import { eq } from "drizzle-orm";
import { courses, purchases, refunds, RefundStatus } from "~/db/schema";
import type { Queryable } from "~/db/types";
import type { TriggerData } from "./catalogue";
import { refundHoldLifted, refundHoldStarted } from "./nudges.server";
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

function getRefundRequestPurchase(tx: Queryable, refundRequestId: number) {
  const request = tx
    .select({ buyerId: purchases.userId, courseId: purchases.courseId })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .where(eq(refunds.id, refundRequestId))
    .get();
  if (!request) throw new Error("Refund request not found");
  return request;
}

/**
 * Refund Request raised: on an Individual Purchase, holds back the buyer's
 * time-based nudges on the course (cancels Not started and Inactive). A Team
 * Licence gives its buyer no Enrollment, so it holds nothing back. Nobody is
 * told.
 */
export function refundRequestRaised(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  if (input.purchaseKind !== "individual_purchase") return;
  const request = getRefundRequestPurchase(tx, input.refundRequestId);
  refundHoldStarted(tx, now, {
    refundRequestId: input.refundRequestId,
    userId: request.buyerId,
    courseId: request.courseId,
  });
}

/**
 * Lifts an Individual Purchase's Refund hold on the buyer's Enrollments still
 * on the course, re-arming their nudges from the real clocks.
 */
function liftRefundHold(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  if (input.purchaseKind !== "individual_purchase") return;
  const request = getRefundRequestPurchase(tx, input.refundRequestId);
  refundHoldLifted(tx, now, {
    userId: request.buyerId,
    courseId: request.courseId,
  });
}

/**
 * Refund Request approved: tells the buyer. An Individual Purchase's
 * Enrollment is already deleted, so its nudges stay cancelled; one kept
 * through a Claimed Seat has them re-armed.
 */
export function refundRequestApproved(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  liftRefundHold(tx, now, input);
  refundRequestDecided(tx, now, RefundStatus.Approved, input);
}

/** Refund Request declined: tells the buyer, and re-arms the nudges. */
export function refundRequestDeclined(
  tx: Queryable,
  now: Date,
  input: { refundRequestId: number; purchaseKind: PurchaseKind }
) {
  liftRefundHold(tx, now, input);
  refundRequestDecided(tx, now, RefundStatus.Declined, input);
}
