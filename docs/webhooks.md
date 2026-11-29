# Webhooks

[Back to README](../README.md)

The labeller can tell you what it did, and when it fails, through two signed [ViteHub Webhooks](https://vitehub.dev/docs/webhooks). Each is off until you set both of its variables.

| Webhook | Variables | Events |
| --- | --- | --- |
| `mail` ([`server/webhooks/mail.ts`](../server/webhooks/mail.ts)) | `LABELLER_WEBHOOK_URL`, `LABELLER_WEBHOOK_SECRET` | `mail.labelled`, `cleanup.completed` |
| `alerts` ([`server/webhooks/alerts.ts`](../server/webhooks/alerts.ts)) | `LABELLER_ALERTS_WEBHOOK_URL`, `LABELLER_ALERTS_WEBHOOK_SECRET` | `invocation.failed`, `schedule.failed` |

## Delivery and signing

Each request is a JSON `POST` with the event name in `x-vitehub-event` and an HMAC-SHA256 of the raw body, keyed with the secret, in `x-hub-signature-256` (`sha256=<hex>`), as GitHub signs its webhooks. A receiver that doesn't answer 2xx within 10 seconds gets the delivery again, up to 4 attempts.

Every body has a `text` line for chat apps. `mail` bodies carry IDs and labels, never a subject, a sender, or message content.

## Events

| Event | When | Body |
| --- | --- | --- |
| `mail.labelled` | A live sync or backfill applies a label. Previews and dry-run mode send nothing. | `messageId`, `threadId`, `label`, `rule` (`null` when Jev chose), `confidence` (Jev's, `null` for a rule), `archived`, `trashed`, `text` |
| `cleanup.completed` | Cleanup moves at least one message to Trash. The counts are the messages Gmail confirmed it moved, not the matches. | `trashed`, `rules` (`[{ rule, trashed }]`), `text` |
| `invocation.failed` | The Agent fails on a message. | `agent`, `invocationId`, `error` (`{ message, code? }`), `failedAt`, `text` |
| `schedule.failed` | The poll or cleanup Schedule throws. | `schedule`, `runId`, `error` (`{ message, code? }`), `failedAt`, `text` |

An alert's `error` never carries the provider's error text, because Gmail's and Jev's errors can quote the message they were given. `error.message` is the error's code or class name and its HTTP status, such as `GMAIL_REQUEST_FAILED (HTTP 500)`. The full error goes to the server log only.

`alerts` waits a minute without new failures before sending the last one, so a Gmail outage sends one alert per minute of quiet, not one per poll, with `x-vitehub-events` counting the failures.

## Slack and Discord

To post into Slack, use a Slack incoming webhook URL. For Discord, add `/slack` to the end of the channel's webhook URL. Both read the `text` field. Neither checks the signature, so the secret only has to be set.

## Setup per host

- **Cloudflare.** Create the Queue in [Cloudflare Workers](./deploy.md#cloudflare-workers), then set the variables as Worker secrets with `pnpm exec wrangler secret put LABELLER_WEBHOOK_URL --config .output/server/wrangler.json` and the same for the other three.
- **Vercel.** Complete the Queues and migration steps in [Vercel](./deploy.md#vercel), then add the variables to the project's environment.
- **Docker.** Add the variables to `.env`. The server applies the migration to its SQLite file on startup and keeps the Queue in `/app/.data`.

On Vercel, the Cron Job functions that run the poll and cleanup Schedules don't load the app's Webhooks, so only mail labelled by push or a backfill sends `mail.labelled`, only cleanup run from the Console or `/api/cleanup` sends `cleanup.completed`, and a failing Schedule sends no `schedule.failed`. Use Cloudflare or Docker if you need every event.

## Inspecting deliveries

`pnpm vitehub webhooks` lists the webhooks and their deliveries, sends a test delivery, and sends a waiting alert now. Delivery bodies stay in the app's Database.
