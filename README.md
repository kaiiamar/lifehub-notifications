# Life Hub notifications backend

Private Vercel functions for authenticated browser AI/push requests and QStash reminder schedules.

## Required environment

| Variable | Purpose |
|---|---|
| `APP_ORIGIN` | Exact frontend origin(s) allowed by CORS, comma-separated, e.g. `https://example.github.io,https://example.vercel.app` |
| `APP_URL` | This backend's HTTPS origin |
| `FIREBASE_SERVICE_ACCOUNT` | Firebase Admin service-account JSON |
| `LIFEHUB_FIREBASE_UID` | The only Firebase Authentication UID allowed to call browser APIs |
| `LIFEHUB_USER_ID` | Firestore document ID; defaults to `kai` |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis and rate limiting |
| `QSTASH_TOKEN` | QStash schedule administration |
| `QSTASH_CALLBACK_SECRET` | Random bearer secret placed on QStash deliveries |
| `CRON_SECRET` | Bearer secret required by the cron endpoint |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_EMAIL` | Web Push credentials |
| `ANTHROPIC_API_KEY` | AI narrative and review generation |
| `MCP_ISSUER` | Public HTTPS origin of this backend for the Claude connector (normally the same as `APP_URL`) |
| `FIREBASE_WEB_CONFIG` | Public Firebase web config JSON used by the connector sign-in page (same values as the Life Hub frontend) |
| `LIFEHUB_DEPOSIT_GOAL_ID` | Optional. Savings goal id reported as the house deposit; otherwise the first goal named "deposit" |

The Telegram bot was removed in February 2026 (unused). Its `TELEGRAM_*`
environment variables can be deleted from Vercel, and the bot webhook
dropped via `https://api.telegram.org/bot<token>/deleteWebhook`.

Generate long independent random values for every `*_SECRET`; never commit them.

## Security model

- Browser endpoints verify a Firebase ID token and bind it to `LIFEHUB_FIREBASE_UID`.
- Browser CORS is restricted to `APP_ORIGIN`; submitted user IDs are ignored.
- QStash destinations require `QSTASH_CALLBACK_SECRET`.
- Reminder schedules use the browser's validated IANA timezone. Stable per-user schedule IDs and Redis occurrence claims prevent duplicate delivery across repeated device setup.
- Each reminder sync deletes this backend's own leftover QStash schedules (Telegram prompts, old user IDs, reminders now off). The QStash free plan allows 10 schedules, so leftovers can block new reminders. Schedules of other projects are not touched.
- Push subscriptions are stored per device endpoint in the Redis hash `subs:<uid>`; each reminder goes to every device and endpoints answering 404/410 are pruned. The pre-v95 key `sub:<uid>` is still read and mirrors the latest device. Retired reminder ids (`morning`, `aws-study`) are never scheduled or sent.
- Cron endpoints fail closed when their secret is absent.
- Mutable and AI endpoints enforce request-size and Redis-backed rate limits.

## Claude connector (MCP)
`/mcp` is a stateless Streamable HTTP MCP server. Four tools read app data:
`get_finance_summary`, `get_savings_history`, `get_fitness_summary` and
`get_monthly_checkin`. They read `users/{LIFEHUB_USER_ID}/domains/*` (never the
legacy root `state`), skip tombstones, and return only numbers, dates and names.
`get_monthly_checkin` is the only tool that returns free text: the four monthly
check-in answers, each at most 280 characters.

`save_daily_health` is the only tool that writes. It merges steps, calories,
protein, weight and workouts into `users/{LIFEHUB_USER_ID}/healthDays/{date}`,
and `get_daily_health` reads them back. This data is deliberately outside
`domains/*`, because the app stops syncing if it finds a domain it does not know.
`GET /api/health-days` gives the signed-in app the last 31 days of saved steps
and water, and nothing else; the app copies them into its own log. In
`get_fitness_summary`, saved Apple Health steps take priority over typed steps;
weight and water are returned only by `get_daily_health`. It
also reads the app's own log: weight and workouts logged in the app win over
saved ones, and the app's water log fills days with no saved Apple Health total.

OAuth for Claude uses dynamic client registration (`/oauth/register`), PKCE S256
(`/oauth/authorize`, `/oauth/token`) and the metadata documents under
`/.well-known/`. Sign-in is the Life Hub Firebase email/password account and is
bound to `LIFEHUB_FIREBASE_UID`. Only Claude's callback URLs are accepted. Codes
last 60 seconds and are single use; access tokens last 1 hour and refresh tokens
30 days with rotation. Redis stores only SHA-256 hashes. To cut off access, set
the Redis key `mcp:revoke-before` to the current Unix time in milliseconds; every
token issued before it is rejected on the next call.
## Deploy

1. Configure all relevant variables in Vercel and redeploy.
2. Confirm the deployed Firestore rule contains the real UID, not the repository placeholder.
3. Smoke-test authenticated AI, push subscription, and one scheduled callback.

The checked-in configuration does not perform live setup, schedule deletion, credential rotation, or Firestore deployment.

## Revisioned state storage

The legacy `users/{LIFEHUB_USER_ID}.state` JSON string is retained unchanged as
a rollback source. Current data is stored as one document per top-level state
area at `users/{LIFEHUB_USER_ID}/domains/{domain}`. Each document contains
`data`, `deleted`, `revision`, `schemaVersion`, `updatedAt`, and `updatedBy`.

Browser writes compare the revision they loaded before updating a domain. A
mismatch never overwrites newer data: the browser asks which version to keep.
Deletions use tombstones so legacy values cannot reappear during migration.

Rollback can serve an older frontend against the untouched legacy root, but it
will not include changes made after domain migration. Export a version 2 backup
before any rollback and do not delete domain documents.
