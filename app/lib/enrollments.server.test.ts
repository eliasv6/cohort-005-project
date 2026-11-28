import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { RefundStatus, UserRole } from "~/db/schema";
import {
  SEAT_ON_HOLD,
  SEAT_REFUNDED,
  claimSeat,
  makeIndividualPurchase,
} from "./enrollments.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date(2026, 9, 6, 12, 0, 0);

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let teamAdmin: typeof schema.users.$inferSelect;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  teamAdmin = db
    .insert(schema.users)
    .values({ name: "Tia", email: "tia@example.com", role: UserRole.Student })
    .returning()
    .get();
});

/** What `work` throws: claimSeat refuses with a thrown response. */
function thrownBy(work: () => unknown) {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("expected it to throw");
}

function purchasesOf(userId: number) {
  return db
    .select()
    .from(schema.purchases)
    .where(eq(schema.purchases.userId, userId))
    .all();
}

function buySeat(country: string | null = "US") {
  const team = db.insert(schema.teams).values({}).returning().get();
  const purchase = db
    .insert(schema.purchases)
    .values({
      userId: teamAdmin.id,
      courseId: base.course.id,
      amountPaid: 7900,
      country,
    })
    .returning()
    .get();
  const seat = db
    .insert(schema.coupons)
    .values({
      teamId: team.id,
      courseId: base.course.id,
      code: `SEAT-${purchase.id}`,
      purchaseId: purchase.id,
    })
    .returning()
    .get();
  return { purchase, seat };
}

describe("an Individual Purchase", () => {
  it("records the Purchase and enrolls the buyer at the injected time", () => {
    const { purchase, enrollment } = makeIndividualPurchase(db, NOW, {
      buyerId: base.user.id,
      courseId: base.course.id,
      amountPaid: 4900,
      country: "BR",
    });

    expect(purchase).toMatchObject({
      userId: base.user.id,
      amountPaid: 4900,
      country: "BR",
      createdAt: NOW.toISOString(),
    });
    expect(enrollment).toMatchObject({
      userId: base.user.id,
      courseId: base.course.id,
      enrolledAt: NOW.toISOString(),
    });
  });

  it("refuses a buyer who is already enrolled, and records no Purchase", () => {
    makeIndividualPurchase(db, NOW, {
      buyerId: base.user.id,
      courseId: base.course.id,
      amountPaid: 4900,
      country: null,
    });

    expect(() =>
      makeIndividualPurchase(db, NOW, {
        buyerId: base.user.id,
        courseId: base.course.id,
        amountPaid: 4900,
        country: null,
      })
    ).toThrow("This Student already has an Enrollment on this course");
    expect(purchasesOf(base.user.id)).toHaveLength(1);
  });
});

describe("claiming a Seat", () => {
  it("claims the Seat and enrolls the Student at the injected time", () => {
    const { seat } = buySeat("US");

    const result = claimSeat(db, NOW, {
      code: seat.code,
      userId: base.user.id,
      userCountry: "US",
    });

    expect(result).toMatchObject({
      enrollment: {
        userId: base.user.id,
        courseId: base.course.id,
        enrolledAt: NOW.toISOString(),
      },
    });
    const claimed = db
      .select()
      .from(schema.coupons)
      .where(eq(schema.coupons.id, seat.id))
      .get();
    expect(claimed).toMatchObject({
      redeemedByUserId: base.user.id,
      redeemedAt: NOW.toISOString(),
    });
  });

  it("refuses a code that does not exist", () => {
    expect(
      thrownBy(() =>
        claimSeat(db, NOW, {
          code: "NOPE",
          userId: base.user.id,
          userCountry: "",
        })
      )
    ).toMatchObject({
      data: "No Seat has this redeem code.",
      init: { status: 404 },
    });
  });

  it("refuses a Seat someone has already claimed", () => {
    const { seat } = buySeat(null);
    claimSeat(db, NOW, {
      code: seat.code,
      userId: teamAdmin.id,
      userCountry: "",
    });

    expect(
      thrownBy(() =>
        claimSeat(db, NOW, {
          code: seat.code,
          userId: base.user.id,
          userCountry: "",
        })
      )
    ).toMatchObject({
      data: "This Seat has already been claimed.",
      init: { status: 409 },
    });
  });

  it("holds a Seat while its Team Licence has an Open Refund Request", () => {
    const { purchase, seat } = buySeat(null);
    db.insert(schema.refunds)
      .values({
        purchaseId: purchase.id,
        status: RefundStatus.Open,
        reason: "x",
      })
      .run();

    expect(
      thrownBy(() =>
        claimSeat(db, NOW, {
          code: seat.code,
          userId: base.user.id,
          userCountry: "",
        })
      )
    ).toMatchObject({ data: SEAT_ON_HOLD, init: { status: 409 } });
  });

  it("refuses a Seat whose Team Licence was refunded", () => {
    const { seat } = buySeat(null);
    db.update(schema.coupons)
      .set({ refundedAt: NOW.toISOString() })
      .where(eq(schema.coupons.id, seat.id))
      .run();

    expect(
      thrownBy(() =>
        claimSeat(db, NOW, {
          code: seat.code,
          userId: base.user.id,
          userCountry: "",
        })
      )
    ).toMatchObject({ data: SEAT_REFUNDED, init: { status: 409 } });
  });

  it("refuses a Student who already has an Enrollment on the course", () => {
    makeIndividualPurchase(db, NOW, {
      buyerId: base.user.id,
      courseId: base.course.id,
      amountPaid: 4900,
      country: null,
    });
    const { seat } = buySeat(null);

    expect(
      thrownBy(() =>
        claimSeat(db, NOW, {
          code: seat.code,
          userId: base.user.id,
          userCountry: "",
        })
      )
    ).toMatchObject({
      data: "You are already enrolled in this course.",
      init: { status: 409 },
    });
  });

  it("refuses a Student in a different country from the buyer", () => {
    const { seat } = buySeat("US");

    expect(
      thrownBy(() =>
        claimSeat(db, NOW, {
          code: seat.code,
          userId: base.user.id,
          userCountry: "BR",
        })
      )
    ).toMatchObject({
      data: "This Seat can only be claimed from the same country as the purchaser.",
      init: { status: 403 },
    });
  });
});
