import { describe, it, expect } from "vitest";
import { describeNoteDraft } from "../index";
import { MAX_NOTE_LENGTH } from "~/lib/notes";

describe("describeNoteDraft", () => {
  it("treats an empty box with no saved note as saved, with nothing to save", () => {
    expect(describeNoteDraft("", null)).toEqual({
      status: "saved",
      length: 0,
      limit: MAX_NOTE_LENGTH,
      canSave: false,
    });
  });

  it("lets new text be saved", () => {
    expect(describeNoteDraft("Generics are like arguments", null)).toEqual({
      status: "unsaved",
      length: 27,
      limit: MAX_NOTE_LENGTH,
      canSave: true,
    });
  });

  it("reports text that matches the saved note as saved", () => {
    const draft = describeNoteDraft("My note", "My note");
    expect(draft.status).toBe("saved");
    expect(draft.canSave).toBe(false);
  });

  it("ignores surrounding whitespace, because the server trims it", () => {
    const draft = describeNoteDraft("  My note \n", "My note");
    expect(draft.status).toBe("saved");
    expect(draft.length).toBe(7);
  });

  it("reports an edit to a saved note as unsaved", () => {
    const draft = describeNoteDraft("My note, edited", "My note");
    expect(draft.status).toBe("unsaved");
    expect(draft.canSave).toBe(true);
  });

  it("does not offer to save a cleared note, which the server would reject", () => {
    const draft = describeNoteDraft("   ", "My note");
    expect(draft.status).toBe("empty");
    expect(draft.canSave).toBe(false);
  });

  it("accepts a note exactly at the limit", () => {
    const draft = describeNoteDraft("a".repeat(MAX_NOTE_LENGTH), null);
    expect(draft.status).toBe("unsaved");
    expect(draft.length).toBe(MAX_NOTE_LENGTH);
  });

  it("blocks a note one character over the limit", () => {
    const draft = describeNoteDraft("a".repeat(MAX_NOTE_LENGTH + 1), null);
    expect(draft.status).toBe("too-long");
    expect(draft.canSave).toBe(false);
  });

  it("reports over the limit even when it matches the saved body", () => {
    const long = "a".repeat(MAX_NOTE_LENGTH + 1);
    expect(describeNoteDraft(long, long).status).toBe("too-long");
  });
});
