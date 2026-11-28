import { z } from "zod";
import type { NotificationCategory } from "./catalogue";

// ─── Notification preferences: the contract ───
// GET and PUT /api/notifications/preferences speak these shapes, and both
// sides parse them: the server its request, the settings card its response.
// No server imports here, so the card can import it.
//
// Category mutes live in Knock. Per-course Motivation mutes live in Cadence
// (a flag on the Enrollment): the response lists the muted courses as
// `courses`, and the update union has a `kind: "course"` member.

export type PreferenceRole = "student" | "instructor";

/** The categories each role can mute, in the order the card shows them. */
export const mutableCategories = {
  // `courses` is New material only: Refund decided overrides preferences.
  student: ["discussion", "motivation", "courses"],
  instructor: ["discussion", "course-activity"],
} as const satisfies Record<PreferenceRole, readonly NotificationCategory[]>;

const category = z.enum([
  "discussion",
  "motivation",
  "courses",
  "course-activity",
]) satisfies z.ZodType<NotificationCategory>;

export const notificationPreferencesSchema = z
  .object({
    categories: z.array(
      z.object({ category, muted: z.boolean() }).strict()
    ),
    /** The courses whose progress Notifications are muted, by title. */
    courses: z.array(
      z.object({ courseId: z.number().int(), title: z.string() }).strict()
    ),
  })
  .strict();

export type NotificationPreferences = z.infer<
  typeof notificationPreferencesSchema
>;

export const preferenceUpdateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("category"), category, muted: z.boolean() }).strict(),
  // Your progress for one course (Not started, Inactive, halfway, Completed).
  z
    .object({
      kind: z.literal("course"),
      courseId: z.number().int().positive(),
      muted: z.boolean(),
    })
    .strict(),
]);

export type PreferenceUpdate = z.infer<typeof preferenceUpdateSchema>;
