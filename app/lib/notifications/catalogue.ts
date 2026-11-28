import { z } from "zod";

// ─── The Notification catalogue ───
// Cadence's contract with Knock: one entry per Notification type, keyed by its
// Knock workflow key. Each entry's `data` schema is what that workflow's
// templates read (see scripts/setup-knock-workflows.sh), and the strict Knock
// fake rejects any trigger whose `data` fails it. No server imports here, so
// the Inbox can read the tabs and categories too.
//
// To add a type: add an entry below. Build its `data` from `basePayload` (and
// `discussionPayload` for Discussion types), then `.strict()` it. The entry
// also says how the client shows it (`icon`, a toast's `toastAction`, whether
// its row offers `mutableForCourse`), so no other table needs a new row.

/** Knock workflow categories: what Mutes and the Inbox's type tabs work by. */
export const notificationCategories = [
  "discussion",
  "motivation",
  "courses",
  "course-activity",
] as const;

export type NotificationCategory = (typeof notificationCategories)[number];

export type NotificationRecipientRole = "student" | "instructor" | "buyer";

export type InboxTab =
  // Students
  | "discussion"
  | "your-progress"
  | "courses-and-refunds"
  // Instructors
  | "questions-and-replies"
  | "course-activity";

/** Ids travel as strings, the way Knock's trigger-data filters match them. */
const id = z.string().regex(/^\d+$/, "an id must be a string of digits");

/** Every trigger carries these. `occurred_at` is the outbox row's creation time. */
const basePayload = z.object({
  occurred_at: z.string().datetime(),
  url: z.string().startsWith("/"),
  course_id: id,
  course_title: z.string().min(1),
});

const discussionPayload = basePayload.extend({
  lesson_id: id,
  lesson_title: z.string().min(1),
  question_id: id,
});

/** Types 1, 2 and 11: a Discussion Notification about one Reply. */
const replyPayload = discussionPayload.extend({
  reply_id: id,
});

/** Your progress types: the Enrollment, and the lesson the link points at. */
const progressPayload = basePayload.extend({
  enrollment_id: id,
  lesson_title: z.string().min(1),
});

/**
 * The icon an Inbox row and a toast show. The client maps each name to its
 * icon component, so the catalogue stays free of UI imports.
 */
export type NotificationIcon =
  | "discussion"
  | "progress"
  | "completed"
  | "course"
  | "refund"
  | "course-activity";

export type NotificationType = {
  /** The type's number in the spec's catalogue table. */
  number: number;
  category: NotificationCategory;
  recipientRole: NotificationRecipientRole;
  tab: InboxTab;
  /** Whether the trigger must carry Knock's `actor` (the acting person). */
  actor: "required" | "none";
  /**
   * The Knock workflow has "Override recipient preferences" on (set in the
   * dashboard), so a category Mute never hides it.
   */
  overridesPreferences?: true;
  icon: NotificationIcon;
  /** A Discussion toast's action, worded for the type ("View thread" if unset). */
  toastAction?: string;
  /** Its Inbox row offers "Mute this course" (Your progress for one course). */
  mutableForCourse?: true;
  data: z.ZodType<Record<string, unknown>>;
};

/**
 * New material: the announced lessons in course order (at least one), and the
 * Instructor's note, or null without one. A feed client in Knock's default
 * compact mode drops the `lessons` array from `data`, so an Inbox row that
 * lists them must fetch with `mode: "rich"`. The template body renders from
 * the full payload either way.
 */
const newMaterialPayload = basePayload
  .extend({
    announcement_id: id,
    lessons: z
      .array(z.object({ id, title: z.string().min(1) }).strict())
      .min(1),
    note: z.string().min(1).nullable(),
  })
  .strict();

export const notificationCatalogue = {
  "question-answered": {
    number: 1,
    category: "discussion",
    recipientRole: "student",
    tab: "discussion",
    actor: "required",
    icon: "discussion",
    toastAction: "Read the Answer",
    data: replyPayload.strict(),
  },
  "new-reply": {
    number: 2,
    category: "discussion",
    recipientRole: "student",
    tab: "discussion",
    actor: "required",
    icon: "discussion",
    toastAction: "View thread",
    data: replyPayload.strict(),
  },
  "new-material": {
    number: 3,
    category: "courses",
    recipientRole: "student",
    tab: "courses-and-refunds",
    actor: "required",
    icon: "course",
    data: newMaterialPayload,
  },
  "new-question": {
    number: 10,
    category: "discussion",
    recipientRole: "instructor",
    tab: "questions-and-replies",
    actor: "required",
    icon: "discussion",
    toastAction: "Answer",
    data: discussionPayload.strict(),
  },
  // A delay until `due_at`, then the feed. `url` is the course's first lesson,
  // and `lesson_title` is its title. Cadence never sends a due time that is
  // used up: a nudge whose due time has passed is not triggered at all.
  "not-started": {
    number: 5,
    category: "motivation",
    recipientRole: "student",
    tab: "your-progress",
    actor: "none",
    icon: "progress",
    mutableForCourse: true,
    data: progressPayload
      .extend({ due_at: z.string().datetime() })
      .strict()
      .refine(
        (data) => Date.parse(data.due_at) > Date.parse(data.occurred_at),
        {
          message:
            "due_at must be after occurred_at: a passed due time is used up",
          path: ["due_at"],
        }
      ),
  },
  // A delay until `first_due_at` → feed, then a delay until `second_due_at` →
  // feed; each feed step is skipped when its due time is null. Cadence sends
  // null for a step that is used up or out of budget, never a passed time.
  // `url` is the next incomplete lesson, and `lesson_title` is its title.
  inactive: {
    number: 6,
    category: "motivation",
    recipientRole: "student",
    tab: "your-progress",
    actor: "none",
    icon: "progress",
    mutableForCourse: true,
    data: progressPayload
      .extend({
        first_due_at: z.string().datetime().nullable(),
        second_due_at: z.string().datetime().nullable(),
      })
      .strict()
      .refine(
        (data) => data.first_due_at !== null || data.second_due_at !== null,
        {
          message: "an inactive trigger needs at least one live due time",
          path: ["first_due_at"],
        }
      )
      .refine(
        (data) =>
          [data.first_due_at, data.second_due_at].every(
            (dueAt) =>
              dueAt === null || Date.parse(dueAt) > Date.parse(data.occurred_at)
          ),
        {
          message:
            "a due time must be after occurred_at: a passed due time goes as null",
          path: ["second_due_at"],
        }
      ),
  },
  // `url` is the next incomplete lesson, and `lesson_title` is its title.
  halfway: {
    number: 7,
    category: "motivation",
    recipientRole: "student",
    tab: "your-progress",
    actor: "none",
    icon: "progress",
    mutableForCourse: true,
    data: progressPayload.strict(),
  },
  // `url` is the course page with the rating open (`#rate`), and
  // `lesson_title` is the Student's latest completed lesson on the course.
  "course-completed": {
    number: 9,
    category: "motivation",
    recipientRole: "student",
    tab: "your-progress",
    actor: "none",
    icon: "completed",
    data: progressPayload.strict(),
  },
  "instructor-new-reply": {
    number: 11,
    category: "discussion",
    recipientRole: "instructor",
    tab: "questions-and-replies",
    actor: "required",
    icon: "discussion",
    toastAction: "View thread",
    data: replyPayload.strict(),
  },
  "refund-request-decided": {
    number: 4,
    category: "courses",
    recipientRole: "buyer",
    tab: "courses-and-refunds",
    // From Cadence, not a person: the buyer isn't told which Platform Admin
    // decided.
    actor: "none",
    icon: "refund",
    overridesPreferences: true,
    data: basePayload
      .extend({
        decision: z.enum(["approved", "declined"]),
        purchase_kind: z.enum(["individual_purchase", "team_licence"]),
      })
      .strict(),
  },
  // One summary per Instructor and course, archived and replaced on each
  // bump until it is read. `url` is the course's Students page. The template
  // leaves out zero counts. `ratings_average` is null with no ratings.
  "course-activity": {
    number: 12,
    category: "course-activity",
    recipientRole: "instructor",
    tab: "course-activity",
    actor: "none",
    icon: "course-activity",
    data: basePayload
      .extend({
        since: z.string().datetime(),
        new_enrollments: z.number().int().min(0),
        completions: z.number().int().min(0),
        ratings_count: z.number().int().min(0),
        ratings_average: z.number().min(1).max(5).nullable(),
      })
      .strict(),
  },
} as const satisfies Record<string, NotificationType>;

export type WorkflowKey = keyof typeof notificationCatalogue;

/** The `data` a type's trigger sends to Knock. */
export type TriggerData<K extends WorkflowKey> = z.infer<
  (typeof notificationCatalogue)[K]["data"]
>;

export function isWorkflowKey(key: string): key is WorkflowKey {
  return Object.hasOwn(notificationCatalogue, key);
}

/** A workflow key's catalogue entry, or null for a key Cadence doesn't know. */
export function notificationType(key: string): NotificationType | null {
  return isWorkflowKey(key) ? notificationCatalogue[key] : null;
}

/** Whether a row of this type offers "Mute this course". */
export function canMuteForCourse(key: string): boolean {
  return notificationType(key)?.mutableForCourse === true;
}

// ─── Inbox tabs ───
// Each role's tabs: All, Unread, then one tab per Inbox-tab value. A type tab
// covers the categories of the catalogue entries whose `tab` names it, and
// both its feed and Mark all read cover every type in those categories. A tab
// whose types haven't shipped yet still shows, and is empty.

/** One tab of the Inbox: All, Unread, or a type tab. */
export type InboxFilter = "all" | "unread" | InboxTab;

export const inboxFilters = [
  "all",
  "unread",
  "discussion",
  "your-progress",
  "courses-and-refunds",
  "questions-and-replies",
  "course-activity",
] as const satisfies readonly InboxFilter[];

export const inboxTabLabels: Record<InboxFilter, string> = {
  all: "All",
  unread: "Unread",
  discussion: "Discussion",
  "your-progress": "Your progress",
  "courses-and-refunds": "Courses & Refunds",
  "questions-and-replies": "Questions & Replies",
  "course-activity": "Course Activity",
};

export const inboxTabsByRole: Record<"student" | "instructor", InboxFilter[]> =
  {
    student: [
      "all",
      "unread",
      "discussion",
      "your-progress",
      "courses-and-refunds",
    ],
    instructor: ["all", "unread", "questions-and-replies", "course-activity"],
  };

function typesInTab(tab: InboxTab): [WorkflowKey, NotificationType][] {
  return Object.entries(notificationCatalogue).flatMap(([key, type]) =>
    isWorkflowKey(key) && type.tab === tab ? [[key, type]] : []
  );
}

/**
 * The categories a type tab covers: those of the types whose `tab` names it.
 * Its feed query filters by these (Knock feeds filter by category, not by a
 * list of workflows). Empty for an unshipped tab.
 */
export function categoriesForTab(tab: InboxTab): NotificationCategory[] {
  return [...new Set(typesInTab(tab).map(([, type]) => type.category))];
}

/**
 * The workflow keys a tab covers: every type in the tab's categories, so Mark
 * all read covers exactly what the tab's feed shows (an Instructor with an
 * Enrollment sees Student Discussion types under Questions & Replies). All and
 * Unread cover every workflow (null); an unshipped tab covers none.
 */
export function workflowsForTab(tab: InboxFilter): WorkflowKey[] | null {
  if (tab === "all" || tab === "unread") return null;
  const categories = categoriesForTab(tab);
  return Object.entries(notificationCatalogue).flatMap(([key, type]) =>
    isWorkflowKey(key) && categories.includes(type.category) ? [key] : []
  );
}
