import { useState } from "react";
import { useFetcher } from "react-router";
import { Lock, NotebookPen } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Card, CardContent } from "~/components/ui/card";
import { Textarea } from "~/components/ui/textarea";
import { cn, formatRelativeTime } from "~/lib/utils";
import {
  describeNoteDraft,
  type NoteDraft,
  type NoteDraftStatus,
} from "~/modules/lesson-note";

export type SavedNote = { body: string; updatedAt: string } | null;

// Mount with `key={lessonId}`: the draft is seeded from `note` once, so a new
// lesson needs a fresh component rather than the previous lesson's draft.
export function LessonNote({ note }: { note: SavedNote }) {
  const fetcher = useFetcher<{ ok: boolean; error?: string }>();
  const [body, setBody] = useState(note?.body ?? "");
  const [submittedBody, setSubmittedBody] = useState<string | null>(null);
  const isSaving = fetcher.state !== "idle";
  // The server's error describes the text it was sent; once the Student edits
  // the box, the draft status describes it better.
  const serverError =
    isSaving || body !== submittedBody ? undefined : fetcher.data?.error;
  const draft = describeNoteDraft(body, note?.body ?? null);

  return (
    <Card className="mb-8">
      <CardContent>
        <NoteHeader />

        <fetcher.Form
          method="post"
          className="space-y-2"
          onSubmit={() => setSubmittedBody(body)}
        >
          <input type="hidden" name="intent" value="save-note" />
          <Textarea
            name="body"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder="Jot down what you want to remember from this lesson..."
            aria-label="Your notes"
            aria-invalid={draft.status === "too-long" || undefined}
            className="min-h-32 resize-y"
          />

          <div className="flex items-center gap-3">
            <Button
              type="submit"
              size="sm"
              disabled={isSaving || !draft.canSave}
            >
              {isSaving ? "Saving..." : "Save note"}
            </Button>
            <NoteStatus
              status={draft.status}
              serverError={serverError}
              updatedAt={note?.updatedAt}
            />
            <CharacterCount draft={draft} />
          </div>
        </fetcher.Form>
      </CardContent>
    </Card>
  );
}

function NoteStatus({
  status,
  serverError,
  updatedAt,
}: {
  status: NoteDraftStatus;
  serverError: string | undefined;
  updatedAt: string | undefined;
}) {
  if (serverError) {
    return <span className="text-sm text-destructive">{serverError}</span>;
  }
  if (status === "too-long") {
    return (
      <span className="text-xs text-destructive">
        Too long to save. Shorten it first.
      </span>
    );
  }
  if (status === "empty") {
    return (
      <span className="text-xs text-muted-foreground">
        A note can't be blank.
      </span>
    );
  }
  if (status === "unsaved") {
    return (
      <span className="text-xs text-muted-foreground">Unsaved changes</span>
    );
  }
  if (!updatedAt) return null;
  return (
    <span suppressHydrationWarning className="text-xs text-muted-foreground">
      Saved {formatRelativeTime(updatedAt)}
    </span>
  );
}

function NoteHeader() {
  return (
    <div className="mb-4 flex items-start justify-between gap-4">
      <div className="flex items-center gap-2">
        <NotebookPen className="size-5 text-primary" />
        <h2 className="text-xl font-semibold">Your notes</h2>
      </div>
      <span className="flex items-center gap-1 text-xs text-muted-foreground">
        <Lock className="size-3" />
        Only you can see these
      </span>
    </div>
  );
}

function CharacterCount({ draft }: { draft: NoteDraft }) {
  return (
    <span
      className={cn(
        "ml-auto text-xs",
        draft.status === "too-long"
          ? "text-destructive"
          : "text-muted-foreground"
      )}
    >
      {draft.length} / {draft.limit}
    </span>
  );
}
