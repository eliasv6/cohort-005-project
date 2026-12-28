import { MAX_NOTE_LENGTH } from "~/lib/notes";

export type NoteDraftStatus = "empty" | "too-long" | "unsaved" | "saved";

export type NoteDraft = {
  status: NoteDraftStatus;
  /** Characters the server will store: it trims the body before saving. */
  length: number;
  limit: number;
  canSave: boolean;
};

export function draftOf(draft: string, savedBody: string | null): NoteDraft {
  const body = draft.trim();
  const status = statusOf(body, savedBody);
  return {
    status,
    length: body.length,
    limit: MAX_NOTE_LENGTH,
    canSave: status === "unsaved",
  };
}

function statusOf(body: string, savedBody: string | null): NoteDraftStatus {
  if (body.length > MAX_NOTE_LENGTH) return "too-long";
  if (body === (savedBody ?? "")) return "saved";
  if (body.length === 0) return "empty";
  return "unsaved";
}
