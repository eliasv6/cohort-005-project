import { and, eq } from "drizzle-orm";
import { coupons, courses, enrollments, purchases } from "~/db/schema";
import type { Queryable, Tx } from "~/db/types";
import * as notifications from "~/lib/notifications.server";
import { getSeatAvailability } from "~/lib/refunds.server";

// ─── Creating Enrollments ───
// The two ways a Student gets an Enrollment: an Individual Purchase, or
// claiming a Seat on a Team Licence. Each function takes the database (or a
// transaction), the current time and its input, and does its writes in one
// transaction. Both go through createEnrollment.

type Enrollment = typeof enrollments.$inferSelect;
type Purchase = typeof purchases.$inferSelect;

export const SEAT_ON_HOLD =
  "This seat can't be claimed right now. Ask the person who shared it with you.";
export const SEAT_REFUNDED =
  "This seat is no longer available. Ask the person who shared it with you.";

function findEnrollment(db: Queryable, userId: number, courseId: number) {
  return db
    .select()
    .from(enrollments)
    .where(
      and(eq(enrollments.userId, userId), eq(enrollments.courseId, courseId))
    )
    .get();
}

/** The one place an Enrollment is created. */
function createEnrollment(
  tx: Tx,
  now: Date,
  userId: number,
  courseId: number
): Enrollment {
  const enrollment = tx
    .insert(enrollments)
    .values({ userId, courseId, enrolledAt: now.toISOString() })
    .returning()
    .get();
  notifications.enrollmentCreated(tx, now, { enrollmentId: enrollment.id });
  return enrollment;
}

export type IndividualPurchaseInput = {
  buyerId: number;
  courseId: number;
  amountPaid: number;
  country: string | null;
};

/** Records an Individual Purchase and enrolls its buyer. */
export function makeIndividualPurchase(
  db: Queryable,
  now: Date,
  input: IndividualPurchaseInput
): { purchase: Purchase; enrollment: Enrollment } {
  const { buyerId, courseId, amountPaid, country } = input;

  return db.transaction((tx) => {
    if (findEnrollment(tx, buyerId, courseId)) {
      throw new Error("User is already enrolled in this course");
    }

    const course = tx
      .select({ id: courses.id })
      .from(courses)
      .where(eq(courses.id, courseId))
      .get();
    if (!course) {
      throw new Error("Course not found");
    }

    const purchase = tx
      .insert(purchases)
      .values({
        userId: buyerId,
        courseId,
        amountPaid,
        country,
        createdAt: now.toISOString(),
      })
      .returning()
      .get();

    return {
      purchase,
      enrollment: createEnrollment(tx, now, buyerId, courseId),
    };
  });
}

export type ClaimSeatInput = {
  /** The Seat's redeem code. */
  code: string;
  userId: number;
  /** The claiming Student's country, or "" when it is unknown. */
  userCountry: string;
};

export type ClaimSeatResult =
  { ok: true; enrollment: Enrollment } | { ok: false; error: string };

/** Claims a Seat through its redeem code and enrolls the Student. */
export function claimSeat(
  db: Queryable,
  now: Date,
  input: ClaimSeatInput
): ClaimSeatResult {
  const { code, userId, userCountry } = input;

  return db.transaction((tx): ClaimSeatResult => {
    const seat = tx.select().from(coupons).where(eq(coupons.code, code)).get();
    if (!seat) {
      return { ok: false, error: "Coupon not found" };
    }

    if (seat.redeemedByUserId !== null) {
      return { ok: false, error: "Coupon has already been redeemed" };
    }

    const availability = getSeatAvailability(tx, seat);
    if (availability === "on_hold") {
      return { ok: false, error: SEAT_ON_HOLD };
    }
    if (availability === "refunded") {
      return { ok: false, error: SEAT_REFUNDED };
    }

    if (findEnrollment(tx, userId, seat.courseId)) {
      return { ok: false, error: "You are already enrolled in this course" };
    }

    const purchase = tx
      .select()
      .from(purchases)
      .where(eq(purchases.id, seat.purchaseId))
      .get();

    if (purchase?.country && purchase.country !== userCountry) {
      return {
        ok: false,
        error:
          "This coupon can only be redeemed from the same country as the purchaser",
      };
    }

    tx.update(coupons)
      .set({ redeemedByUserId: userId, redeemedAt: now.toISOString() })
      .where(eq(coupons.id, seat.id))
      .run();

    return {
      ok: true,
      enrollment: createEnrollment(tx, now, userId, seat.courseId),
    };
  });
}
