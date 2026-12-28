import { describe, it, expect } from "vitest";
import {
  createCommentSchema,
  deleteCommentSchema,
  editCommentSchema,
} from "../comment-schemas";

describe("comment schemas", () => {
  it("coerces ids from form strings", () => {
    expect(
      createCommentSchema.parse({
        intent: "create-comment",
        body: "hi",
        parentId: "4",
      })
    ).toEqual({ intent: "create-comment", body: "hi", parentId: 4 });
    expect(
      editCommentSchema.parse({
        intent: "edit-comment",
        commentId: "7",
        body: "x",
      })
    ).toEqual({ intent: "edit-comment", commentId: 7, body: "x" });
    expect(
      deleteCommentSchema.parse({ intent: "delete-comment", commentId: "9" })
    ).toEqual({ intent: "delete-comment", commentId: 9 });
  });

  it("lets a top-level comment omit its parent", () => {
    expect(
      createCommentSchema.parse({ intent: "create-comment", body: "hi" })
    ).toEqual({ intent: "create-comment", body: "hi" });
  });

  it("rejects the wrong intent and a non-integer id", () => {
    expect(
      createCommentSchema.safeParse({ intent: "edit-comment", body: "hi" })
        .success
    ).toBe(false);
    expect(
      deleteCommentSchema.safeParse({
        intent: "delete-comment",
        commentId: "1.5",
      }).success
    ).toBe(false);
  });
});
