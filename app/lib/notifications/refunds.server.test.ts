import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { RefundStatus, UserRole } from "~/db/schema";
import {
  approveRefundRequest,
  declineRefundRequest,
  raiseRefundRequest,
} from "~/lib/refunds.server";
import {
  createFakeKnock,
  drainOutbox,
  type FakeKnock,
} from "~/lib/notifications.server";

type TestDb = ReturnType<typeof createTestDb>;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DECIDED = new Date("2026-12-02T09:30:00.000Z");
const LATER = new Date("2026-12-02T09:30:05.000Z");

let db: TestDb;
let base: ReturnType<typeof seedBaseData>;
let platformAdmin: typeof schema.users.$inferSelect;
let knock: FakeKnock;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  knock = createFakeKnock();
  platformAdmin = db
    .insert(schema.users)
    .values({ name: "Pat Admin", email: "pat@example.com", role: UserRole.Admin })
    .returning()
    .get();
});

function buyForSelf(userId: number) {
  const purchase = db
    .insert(schema.purchases)
    .values({
      userId,
      courseId: base.course.id,
      amountPaid: 7900,
      createdAt: NOW.toISOString(),
    })
    .returning()
    .get();
  db.insert(schema.enrollments)
    .values({ userId, courseId: base.course.id, enrolledAt: NOW.toISOString() })
    .run();
  return purchase;
}

function buySeats(userId: number, seats: number) {
  const team = db.insert(schema.teams).values({}).returning().get();
  const purchase = db
    .insert(schema.purchases)
    .values({
      userId,
      courseId: base.course.id,
      amountPaid: 7900 * seats,
      createdAt: NOW.toISOString(),
    })
    .returning()
    .get();
  for (let i = 0; i < seats; i++) {
    db.insert(schema.coupons)
      .values({
        teamId: team.id,
        courseId: base.course.id,
        code: `SEAT-${purchase.id}-${i}`,
        purchaseId: purchase.id,
      })
      .run();
  }
  return purchase;
}

function raise(purchaseId: number, buyerId: number) {
  const result = raiseRefundRequest(
    db,
    purchaseId,
    buyerId,
    "It was not what I expected.",
    NOW
  );
  if (!result.ok) throw new Error(result.error);
  return result.refundRequestId;
}

function approve(refundRequestId: number) {
  const result = approveRefundRequest(
    db,
    refundRequestId,
    platformAdmin.id,
    null,
    DECIDED
  );
  if (!result.ok) throw new Error(result.error);
}

function decline(refundRequestId: number) {
  const result = declineRefundRequest(
    db,
    refundRequestId,
    platformAdmin.id,
    "Past half way.",
    DECIDED
  );
  if (!result.ok) throw new Error(result.error);
}

const buyer = () => ({
  id: String(base.user.id),
  name: "Test User",
  email: "test@example.com",
});

describe("refund-request-decided (type 4)", () => {
  it("tells the buyer their Individual Purchase refund was approved, linking to the dashboard", async () => {
    const purchase = buyForSelf(base.user.id);
    approve(raise(purchase.id, base.user.id));

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([
      {
        workflow: "refund-request-decided",
        recipients: [buyer()],
        actor: null,
        data: {
          occurred_at: DECIDED.toISOString(),
          url: "/dashboard",
          course_id: String(base.course.id),
          course_title: "Test Course",
          decision: "approved",
          purchase_kind: "individual_purchase",
        },
        cancellationKey: null,
        idempotencyKey: expect.stringMatching(/^outbox-\d+$/),
      },
    ]);
  });

  it("tells the buyer their Individual Purchase refund was declined, linking to the course page", async () => {
    const purchase = buyForSelf(base.user.id);
    decline(raise(purchase.id, base.user.id));

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toMatchObject([
      {
        workflow: "refund-request-decided",
        recipients: [buyer()],
        data: {
          occurred_at: DECIDED.toISOString(),
          url: "/courses/test-course",
          decision: "declined",
          purchase_kind: "individual_purchase",
        },
      },
    ]);
  });

  it("tells the Team Admin their Team Licence refund was approved, linking to the Team page", async () => {
    const purchase = buySeats(base.user.id, 3);
    approve(raise(purchase.id, base.user.id));

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toMatchObject([
      {
        workflow: "refund-request-decided",
        recipients: [buyer()],
        data: {
          url: "/team",
          decision: "approved",
          purchase_kind: "team_licence",
        },
      },
    ]);
  });

  it("tells the Team Admin their Team Licence refund was declined, linking to the course page", async () => {
    const purchase = buySeats(base.user.id, 3);
    decline(raise(purchase.id, base.user.id));

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toMatchObject([
      {
        workflow: "refund-request-decided",
        recipients: [buyer()],
        data: {
          url: "/courses/test-course",
          decision: "declined",
          purchase_kind: "team_licence",
        },
      },
    ]);
  });

  it("notifies a decision made after launch on a request raised before it", async () => {
    const purchase = buyForSelf(base.user.id);
    // Raised before launch: written straight to the table, so no event ran.
    const refundRequest = db
      .insert(schema.refunds)
      .values({
        purchaseId: purchase.id,
        reason: "Raised before launch.",
        status: RefundStatus.Open,
        requestedAt: NOW.toISOString(),
      })
      .returning()
      .get();

    approve(refundRequest.id);
    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toMatchObject([
      {
        workflow: "refund-request-decided",
        recipients: [buyer()],
        data: { decision: "approved" },
      },
    ]);
  });

  it("sends nothing when raising a Refund Request, only when deciding it", async () => {
    const purchase = buyForSelf(base.user.id);
    raise(purchase.id, base.user.id);

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([]);
  });

  it("sends nothing when a decision is refused", async () => {
    const purchase = buySeats(base.user.id, 2);
    const refundRequestId = raise(purchase.id, base.user.id);
    // Every Seat claimed, so the Team Licence can only be declined.
    db.update(schema.coupons)
      .set({ redeemedByUserId: base.instructor.id, redeemedAt: NOW.toISOString() })
      .run();

    const result = approveRefundRequest(
      db,
      refundRequestId,
      platformAdmin.id,
      null,
      DECIDED
    );
    await drainOutbox(db, LATER, knock);

    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(knock.triggers).toEqual([]);
  });

  it("sends one Notification when a second Platform Admin decides the same request", async () => {
    const purchase = buyForSelf(base.user.id);
    const refundRequestId = raise(purchase.id, base.user.id);
    approve(refundRequestId);

    const second = declineRefundRequest(
      db,
      refundRequestId,
      platformAdmin.id,
      "Too late.",
      DECIDED
    );
    await drainOutbox(db, LATER, knock);

    expect(second).toMatchObject({ ok: false, status: 409 });
    expect(knock.triggers.map((trigger) => trigger.data.decision)).toEqual([
      "approved",
    ]);
  });

  it("doesn't tell a Platform Admin about deciding their own Refund Request", async () => {
    const purchase = buyForSelf(platformAdmin.id);
    approve(raise(purchase.id, platformAdmin.id));

    await drainOutbox(db, LATER, knock);

    expect(knock.triggers).toEqual([]);
  });
});
