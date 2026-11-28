# Buy Knock for in-app Notifications

Cadence delivers in-app Notifications through Knock rather than building them on its own SQLite file or self-hosting a vendor. Knock's cancellable delays (up to 365 days) run the time-based nudges, so Cadence needs no scheduler. Its feed tokens are signed on our server, so a Knock outage can't block sign-in. Its free tier (10k messages a month) covers the catalogue. In the second round, email becomes an extra channel step in the same workflows instead of a pipeline we build.

## Considered Options

- **In-house** (a Notifications table in `data.db`): the runner-up. It is the cheapest option for in-app, because Notifications are written in the event's own transaction and nudges can be worked out when the Student next loads a page. Rejected because email in the second round would then need a scheduler, a sending provider, unsubscribe handling and retries, all built by us.
- **Self-hosted Novu**: rejected, because it means running MongoDB, Redis, S3 and four services next to one SQLite file.
- **Novu Cloud Free**: rejected, because delays are capped at 24 hours, too short for the 3, 7 and 21-day nudges.
- **Courier**: rejected, because browser tokens are minted by calling Courier (an outage breaks feed sign-in) and its first paid step bills every send.
- **SuprSend Free**: rejected, because it has no batching, digests or preferences.
- **MagicBell Free**: rejected, because it allows only 1k deliveries a month.

## Consequences

- One server module is the only code that creates Notifications. No route or loader calls Knock directly, so email or a different vendor plugs in at that one seam.
- Every trigger is first written to an outbox in SQLite, in the same transaction as the event, then sent to Knock after commit and retried. The outbox is Cadence's own record of what was sent. Read state lives only in Knock, which offers no bulk export.
- Enhanced security is on in every environment. The feed accepts only user tokens signed on the server, and the signing key and secret API key stay in env vars.
- vitest uses an in-memory fake behind the seam. Local dev uses Knock's development environment for the user selected in the DevUI switcher, and falls back to the fake when no keys are set.
- The bell and Inbox depend on Knock's client in the browser. Each email is billed as a separate message once that channel is added.
