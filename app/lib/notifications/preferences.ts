import { z } from "zod";
import type { NotificationCategory } from "./catalogue";

// ─── Notification preferences: the contract ───
// GET and PUT /api/notifications/preferences speak these shapes, and both
// sides parse them: the server its request, the settings card its response.
// No server imports here, so the card can import it.
//
// Category mutes live in Knock. Per-course Motivation mutes (#41) live in
// Cadence: they join as a `courses` list on the response and a
// `kind: "course"` member of the update union.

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
  })
  .strict();

export type NotificationPreferences = z.infer<
  typeof notificationPreferencesSchema
>;

export const preferenceUpdateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("category"), category, muted: z.boolean() }).strict(),
]);

export type PreferenceUpdate = z.infer<typeof preferenceUpdateSchema>;
