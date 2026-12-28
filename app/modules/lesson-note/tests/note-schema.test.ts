import { describe, it, expect } from "vitest";
import { saveNoteSchema } from "../index";
import { MAX_NOTE_LENGTH } from "~/lib/notes";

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
