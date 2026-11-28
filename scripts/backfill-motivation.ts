import { db } from "../app/db";
import { backfillMotivation } from "../app/lib/notifications.server";

// The Motivation phase's one-off launch backfill (spec #22, "Launch
// behaviour"). Run it once against data.db, right before the module starts
// reacting to completions: `npm run db:backfill-motivation`.
//
// It stamps Completed and halfway silently, sets `lastActiveAt`, and enqueues
// the nudges still to come (Not started, Inactive) in the outbox, all in one
// transaction. It never calls Knock: the server's drainer sends the rows,
// paced, when the server next starts, or on its next nudge if it's running.
// Running it again arms nothing more.

const result = backfillMotivation(db, new Date());

console.log("Motivation backfill done.");
console.log(
  `  Stamped silently: ${result.completed} Completed, ${result.halfway} halfway, lastActiveAt on ${result.active} Enrollments.`
);
console.log(
  `  Enqueued: ${result.notStarted} not-started and ${result.inactive} inactive triggers.`
);
console.log(
  "  The server's drainer sends them; start or restart `npm run dev`."
);
