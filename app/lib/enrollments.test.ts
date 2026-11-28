import { describe, expect, it } from "vitest";
import { hasNoEnrollment } from "./enrollments";

describe("hasNoEnrollment", () => {
  it("is false while the student still has an Enrollment", () => {
    expect(hasNoEnrollment({ enrollmentId: 12 })).toBe(false);
  });

  it("is true once the student's Enrollment has ended", () => {
    expect(hasNoEnrollment({ enrollmentId: null })).toBe(true);
  });
});
