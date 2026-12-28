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
