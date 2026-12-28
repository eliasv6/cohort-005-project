import { z } from "zod";
import { MAX_NOTE_LENGTH } from "~/lib/notes";
import { draftOf, type NoteDraft } from "./lib/draft";

export type { NoteDraft, NoteDraftStatus } from "./lib/draft";

/**
 * What the lesson note editor shows for the text in the box: whether it can
 * be saved, and the character count against the limit the server enforces.
 * `savedBody` is the note as last saved, or null when there is none.
 */
export function describeNoteDraft(
  draft: string,
  savedBody: string | null
): NoteDraft {
  return draftOf(draft, savedBody);
}

/**
 * The save-note form, parsed at the edge. It trims the body and enforces the
 * same limit `describeNoteDraft` counts against.
 */
export const saveNoteSchema = z.object({
  body: z
    .string()
    .trim()
    .min(1, "Write something before saving your note.")
    .max(
      MAX_NOTE_LENGTH,
      `Your note is over ${MAX_NOTE_LENGTH.toLocaleString("en")} characters, so it was not saved.`
    ),
});
