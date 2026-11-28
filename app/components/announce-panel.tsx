import { useEffect, useState } from "react";
import { useFetcher } from "react-router";
import { toast } from "sonner";
import { Megaphone } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import type { AnnounceForm } from "~/lib/announcements.server";

// ─── Announce ───
// The course editor's Announce form and its short history. Sending posts the
// `announce` intent to the editor's action. Remount it (key it on the latest
// Announcement) so a send re-ticks from the new baseline.

const NOTE_MAX_LENGTH = 1000;

function students(count: number) {
  return count === 1 ? "1 Student" : `${count} Students`;
}

function formatSentAt(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function AnnouncePanel({ form }: { form: AnnounceForm }) {
  const fetcher = useFetcher();
  const [selected, setSelected] = useState<Set<number>>(
    () =>
      new Set(
        form.modules.flatMap((module) =>
          module.lessons
            .filter((lesson) => lesson.preTicked)
            .map((lesson) => lesson.id)
        )
      )
  );
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const sending = fetcher.state !== "idle";

  useEffect(() => {
    // A refused Announcement throws, and the editor's ErrorBoundary shows why.
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.field === "announcement") {
      toast.success(
        `Announcement sent to ${students(fetcher.data.recipientCount)}.`
      );
    }
  }, [fetcher.state, fetcher.data]);

  function toggle(lessonId: number) {
    setConfirming(false);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(lessonId)) next.delete(lessonId);
      else next.add(lessonId);
      return next;
    });
  }

  function send() {
    // Course order, as the form lists them.
    const lessonIds = form.modules
      .flatMap((module) => module.lessons)
      .filter((lesson) => selected.has(lesson.id))
      .map((lesson) => lesson.id);
    fetcher.submit(
      { intent: "announce", lessonIds: lessonIds.join(","), note },
      { method: "post" }
    );
    setConfirming(false);
  }

  const lessonCount = form.modules.reduce(
    (sum, module) => sum + module.lessons.length,
    0
  );

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Megaphone className="size-4" />
            Announce new material
          </CardTitle>
          <CardDescription>
            Tell the Students enrolled on this course about new or changed
            lessons. Lessons added since the last Announcement are ticked.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {lessonCount === 0 ? (
            <p className="text-sm text-muted-foreground">
              Add a lesson before sending an Announcement.
            </p>
          ) : (
            <fieldset className="space-y-4" disabled={sending}>
              <legend className="mb-2 text-sm font-medium">Lessons</legend>
              {form.modules.map((module) => (
                <div key={module.id} className="space-y-1">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {module.title}
                  </p>
                  {module.lessons.map((lesson) => (
                    <label
                      key={lesson.id}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted"
                    >
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={selected.has(lesson.id)}
                        onChange={() => toggle(lesson.id)}
                      />
                      <span className="flex-1">{lesson.title}</span>
                      {lesson.announcedBefore && (
                        <span className="text-xs text-muted-foreground">
                          Announced before
                        </span>
                      )}
                    </label>
                  ))}
                </div>
              ))}
            </fieldset>
          )}

          <div className="space-y-2">
            <Label htmlFor="announcement-note">Note (optional)</Label>
            <Textarea
              id="announcement-note"
              value={note}
              maxLength={NOTE_MAX_LENGTH}
              disabled={sending}
              placeholder="What changed?"
              onChange={(event) => setNote(event.target.value)}
            />
          </div>

          {confirming ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/50 p-3">
              <span className="flex-1 text-sm">
                This will notify {students(form.recipientCount)} about{" "}
                {selected.size === 1 ? "1 lesson" : `${selected.size} lessons`}.
              </span>
              <Button size="sm" onClick={send} disabled={sending}>
                Send Announcement
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setConfirming(false)}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <Button
                onClick={() => setConfirming(true)}
                disabled={selected.size === 0 || sending}
              >
                <Megaphone className="size-4" />
                {sending ? "Sending…" : "Announce"}
              </Button>
              {selected.size === 0 && lessonCount > 0 && (
                <span className="text-sm text-muted-foreground">
                  Pick at least one lesson.
                </span>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent Announcements</CardTitle>
        </CardHeader>
        <CardContent>
          {form.history.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No Announcements yet.
            </p>
          ) : (
            <ul className="divide-y">
              {form.history.map((announcement) => (
                <li key={announcement.id} className="py-3 text-sm">
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="font-medium">
                      {formatSentAt(announcement.sentAt)}
                    </span>
                    <span className="text-muted-foreground">
                      {students(announcement.recipientCount)}
                    </span>
                  </div>
                  <p className="mt-1 text-muted-foreground">
                    {announcement.lessonTitles.join(", ")}
                  </p>
                  {announcement.note && (
                    <p className="mt-1 whitespace-pre-line">
                      {announcement.note}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
