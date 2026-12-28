import { describe, it, expect } from "vitest";
import {
  createCommentSchema,
  deleteCommentSchema,
  editCommentSchema,
  flattenCourseLessons,
  saveNoteSchema,
} from "../index.server";
import { MAX_NOTE_LENGTH } from "~/lib/notes";

describe("flattenCourseLessons", () => {
  it("lists every lesson in module order, tagged with its module", () => {
    const flat = flattenCourseLessons({
      modules: [
        {
          id: 1,
          title: "Basics",
          lessons: [
            { id: 10, title: "Intro", moduleId: 1 },
            { id: 11, title: "Setup", moduleId: 1 },
          ],
        },
        { id: 2, title: "Empty", lessons: [] },
        {
          id: 3,
          title: "Advanced",
          lessons: [{ id: 30, title: "Generics", moduleId: 3 }],
        },
      ],
    });
    expect(flat).toEqual([
      { id: 10, title: "Intro", moduleId: 1, moduleTitle: "Basics" },
      { id: 11, title: "Setup", moduleId: 1, moduleTitle: "Basics" },
      { id: 30, title: "Generics", moduleId: 3, moduleTitle: "Advanced" },
    ]);
  });
});

describe("saveNoteSchema", () => {
  it("trims the body before storing it", () => {
    expect(saveNoteSchema.parse({ body: "  my note \n" })).toEqual({
      body: "my note",
    });
  });

  it("rejects a blank note with a message for the Student", () => {
    const result = saveNoteSchema.safeParse({ body: "   " });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe(
      "Write something before saving your note."
    );
  });

  it("accepts a note at the limit and rejects one over it", () => {
    expect(
      saveNoteSchema.safeParse({ body: "a".repeat(MAX_NOTE_LENGTH) }).success
    ).toBe(true);
    const over = saveNoteSchema.safeParse({
      body: "a".repeat(MAX_NOTE_LENGTH + 1),
    });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0].message).toBe(
      "Your note is over 2,000 characters, so it was not saved."
    );
  });
});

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
