<h1>
  <img src="./.github/banner.svg" alt="Email labeller: labels new Gmail with your rules first and Jev for the rest" width="100%">
</h1>

[![Built with ViteHub](https://comark-ui.onmax.me/badge.svg?label=built%20with&value=ViteHub&icon=package)](https://vitehub.dev)
[![Labels with Jev](https://comark-ui.onmax.me/badge.svg?label=labels%20with&value=Jev)](https://typesafe.ai)
[![Check](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=vite-hub%2Femail-labeller&workflow=check.yml&icon=github)](https://github.com/vite-hub/email-labeller/actions/workflows/check.yml)
[![version](https://comark-ui.onmax.me/badge.svg?label=version&value=0.1.0)](./package.json)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

Email labeller labels new Gmail Inbox messages, on Cloudflare Workers, Vercel, or in one Docker container. Your rules run first. When no rule matches, [Jev](https://typesafe.ai), TypeSafe's classification model, picks one of your labels from their descriptions and says how sure it is. Rules can also archive, mark as read, star, or trash, and a daily cleanup trashes old labelled mail. It starts in dry-run mode and changes nothing in Gmail until you turn that off.

[How it works](#how-it-works) · [Setup](#setup) · [Jev gateway](#jev-gateway) · [Labels and rules](#labels-and-rules) · [Deploy](#deploy) · [Webhooks](#webhooks) · [Console](#console) · [Admin API](#admin-api) · [Cost](#cost) · [Limits](#limits)

An independent project by [@onmax](https://github.com/onmax), built on [ViteHub](https://vitehub.dev).

## How it works

```text
Gmail watch -> Pub/Sub -> Gmail Channel webhook ─┐
Cron every 5 minutes ───────────────────────┴─> sync Gmail history
  -> first matching rule, or Jev when none matches
  -> apply labels and actions (live mode only) -> save the Channel history cursor in durable state
Cron daily at 04:00 UTC -> trash labelled mail older than its cleanup age
```

- **Gmail Connection.** The app calls the Gmail API through a ViteHub [Connection](https://vitehub.dev/docs/connections) named `google` ([`server/connections/google.ts`](./server/connections/google.ts)). You connect your mailbox once from the Console or CLI. The Connection keeps the grant encrypted in the app's Database, refreshes the access token, and records each write to Gmail.
- **Jev.** It runs through TypeSafe directly, or through Vercel or Cloudflare AI Gateway ([Jev gateway](#jev-gateway)). It sees a message only when no rule matches, and gets the headers, current labels, and the first 1,000 characters of the plain-text body (`LABELLER_BODY_LIMIT`).
- **State per host.** ViteHub owns Gmail parsing, history, retries, and message actions. Its Gmail Channel keeps the history cursor and mailbox lock in a Cloudflare Durable Object, a libSQL database on Vercel, or a SQLite file in Docker. The Database is D1 on Cloudflare, that same libSQL database on Vercel, and a SQLite file in Docker.
- **Invocation journal.** The Agent stores new invocation records in the app's Database on Cloudflare and Vercel by default, and in its separate configured file in Docker. Records hold metadata such as statuses and timings, never mail content or raw provider errors. Admin previews and backfills write no journal records.

## Setup

You need:

- **A Google Cloud project** with the Gmail API and an OAuth client. The steps are below.
- **A key for one Jev gateway:** a TypeSafe API key by default, or a Vercel or Cloudflare AI Gateway. See [Jev gateway](#jev-gateway).
- Node.js 24.15+ and pnpm. Then deploy it to [Cloudflare Workers](#cloudflare-workers), [Vercel](#vercel), or anywhere that runs [Docker](#docker).

Select **Use this template** on GitHub, or clone the repository, then:

```sh
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env   # fill it in; each variable is described there
```

### Set up Google Cloud

1. In the [Google Cloud console](https://console.cloud.google.com), create a project or pick an existing one, and enable the **Gmail API**. One project can hold both the OAuth client and the Pub/Sub topic for push.
2. Open **OAuth consent screen** under Google Auth Platform. A consent screen that is already published works as is. Otherwise, for a personal Gmail account, choose **External**, add the scope `https://www.googleapis.com/auth/gmail.modify`, and **publish** the app. You don't need test users once the app is published. Test users only apply in Testing, where Google also expires refresh tokens after seven days. When you sign in, Google warns that the app is unverified. Choose **Advanced**, then **Go to `<app>` (unsafe)**.
3. Under **Clients**, create an OAuth client of type **Web application**. Add the authorized redirect URIs `https://<your-domain>/_vitehub/connections/callback` for the deployed app and `http://127.0.0.1:4799/callback` to connect from the CLI locally. Put its ID and secret in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
4. Generate `VITEHUB_CONNECTIONS_KEY` (see `.env.example`) and keep a copy. It encrypts the stored grant, so a new key means connecting again.

You connect the mailbox after the app runs, from the [Console](#console) in production or with `pnpm vitehub connections connect google --port 4799` against `pnpm dev`. The grant can read and change all of that mailbox's mail. The labeller only reads mail, changes labels, and moves mail to Trash when you allow it. To revoke it, select **Revoke** on the Connection in the Console, or remove the app at [myaccount.google.com/connections](https://myaccount.google.com/connections).

### Try it locally

Start the dev server with `pnpm dev`. In another terminal, connect your mailbox once and preview what the labeller would do to your Inbox. Open the sign-in URL the connect command prints and accept Google's consent screen. Preview never changes Gmail:

```sh
pnpm vitehub connections connect google --port 4799
pnpm vitehub labeller preview 'in:inbox' --max 10
```

## Jev gateway

`LABELLER_GATEWAY` picks the [ViteHub AI gateway](https://vitehub.dev/docs/gateways/configure) that Jev runs through. Each one reads its own keys:

| `LABELLER_GATEWAY` | Jev model | Set |
| --- | --- | --- |
| `typesafe` (default) | `jev-latest` | `TYPESAFE_API_KEY` from [typesafe.ai](https://typesafe.ai). |
| `vercel` | [`typesafe-ai/jev`](https://vercel.com/ai-gateway/models/jev) | `AI_GATEWAY_API_KEY`. On Vercel, the project's OIDC token (`VERCEL_OIDC_TOKEN`) works without a key. |
| `cloudflare` | `jev-latest` | `TYPESAFE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_AI_GATEWAY_ID`, plus `CLOUDFLARE_AI_GATEWAY_TOKEN` if the gateway requires authentication. The gateway needs a [custom provider](https://vitehub.dev/docs/gateways/configure#typesafe-through-cloudflare-ai-gateway) with the slug `typesafe` and the base URL `https://api.typesafe.ai`. |

TypeSafe directly is the simplest. The AI Gateways add their own logs, rate limits, and billing.

## Labels and rules

Everything the labeller does lives in [`labeller.config.ts`](./labeller.config.ts):

```ts
import type { LabellerOptions } from 'vite-hub/presets/labeller'

export default {
  labels: {
    GitHub: { color: { textColor: '#ffffff', backgroundColor: '#4a86e8' } },
    Promotions: {
      description: 'Marketing, discounts, coupons, and campaigns', // Jev can pick labels with a description
      color: { textColor: '#666666', backgroundColor: '#efefef' },
    },
  },
  rules: {
    github: { from: 'notifications@github.com', label: 'GitHub' },
    promotions: { hasLabel: 'CATEGORY_PROMOTIONS', label: 'Promotions' },
  },
  cleanup: {
    promotions: { label: 'Promotions', olderThan: 14 }, // days
  },
} satisfies Pick<LabellerOptions, 'labels' | 'rules' | 'cleanup'>
```

- **Rules** run in order and the first match wins. A rule can match on `from`, `to`, `subject`, `body`, `listId`, `hasLabel`, `header` (keyed by header name), and `not` (a nested match that must fail). Every field you set must match. Text matches are case-insensitive substrings, or bounded regular expressions written as `"/pattern/flags"`. The preset accepts only literal escapes, alternation, anchors, dots, and the `i`, `m`, `s`, `u` flags; it rejects groups and repetition. A list matches when any item does. `hasLabel` matches Gmail label IDs, including system IDs such as `CATEGORY_PROMOTIONS`.
- **Actions** are `label`, `archive`, `read`, `star`, and `trash`. A rule with no actions leaves the message alone and skips Jev.
- **Jev** chooses among the labels that have a `description`, or none. The preset applies its label only when Jev's answer confidence is at least `LABELLER_MIN_CONFIDENCE` (default `0.6`). Jev never archives or trashes.
- **Colors** must come from [Gmail's label palette](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels). `Parent/Child` names nest in Gmail.
- **Cleanup** keeps starred mail and trashes up to 500 messages per rule per run. Older matches go on the next run.

The Gmail Channel creates missing labels with their configured settings. To create labels with their colors ahead of time, run `pnpm labels:sync`, or `pnpm vitehub labeller labels`. It prints what it would create or update; add `--apply` to make the changes. `labels:sync` calls the authenticated `/api/labels` endpoint. Set `LABELLER_URL` to target your own Worker or local preview. `--hide-unmanaged` also hides every user label not in the config from the sidebar, without removing it from any message.

Three settings guard Gmail, and all start in the safe position:

| Setting | Default | Set it to |
| --- | --- | --- |
| `LABELLER_DRY_RUN` | `true` | `false` to apply decisions. While it's `true`, nothing changes in Gmail. |
| `LABELLER_TRASH_ENABLED` | `false` | `true` to let rules with `trash: true` trash mail. Otherwise those rules still label. |
| `LABELLER_CLEANUP_ENABLED` | `false` | `true` to run the daily cleanup. |

## Deploy

### Cloudflare Workers

The Worker uses KV, a D1 database, a Queue, two Cron Triggers, and a SQLite Durable Object for the Gmail Channel's state. Create these resources first, then put `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`, `CLOUDFLARE_D1_DATABASE_ID`, and optionally `CLOUDFLARE_WORKER_DOMAIN` in `.env`:

- **KV namespace:** `pnpm exec wrangler kv namespace create email-labeller`
- **D1 database:** `pnpm exec wrangler d1 create email-labeller`. The Connection creates its tables on first use, and `pnpm run deploy` applies the Webhooks migration in [`server/databases/default/migrations`](./server/databases/default/migrations).
- **Webhooks Queue:** `pnpm vitehub provision run --host cloudflare`, or `pnpm exec wrangler queues create email-labeller-queue--766974656875622d776562686f6f6b73`. After a build, `queues.producers` in `.output/server/wrangler.json` lists this name.

Then build, set the secrets, and deploy:

```sh
pnpm build
pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET --config .output/server/wrangler.json
pnpm exec wrangler secret put VITEHUB_CONNECTIONS_KEY --config .output/server/wrangler.json
pnpm exec wrangler secret put TYPESAFE_API_KEY --config .output/server/wrangler.json   # or your gateway's key
pnpm exec wrangler secret put VITEHUB_SECRET --config .output/server/wrangler.json
pnpm run deploy
```

Then connect Google from the [Console](#console). Until you do, `/api/health` reports failed syncs. The first Channel poll saves Gmail's current position and labels only mail that arrives after it. Use [backfill](#admin-api) for older mail.

The build copies the non-secret settings from `.env` into the Worker config, so rebuild and redeploy after changing them. Secrets stay on the Worker across deploys. Running `wrangler secret put` deploys the Worker's current code again; setting a secret is a deploy. `pnpm run deploy` refuses a build without `GOOGLE_CLIENT_ID` or the D1 database, stops when the Queue doesn't exist or Wrangler can't check it, and applies pending D1 migrations before deploying.

To deploy every push to `main`, connect the repository in **Workers Builds** with the build command `pnpm build && pnpm typecheck` and the deploy command `pnpm run deploy`. Build variables are separate from `.env`, so add the non-secret settings under **Settings → Builds** and update them whenever you add or rename a setting. To deploy from GitHub Actions instead, add them as repository variables, a `CLOUDFLARE_API_TOKEN` secret, and `DEPLOY_ENABLED=true`. Unset `LABELLER_*` variables fall back to their safe defaults, so set `LABELLER_DRY_RUN=false` there too.

### Vercel

On Vercel, the labeller runs as Vercel Functions, the two Schedules are Vercel Cron Jobs, and the Gmail Channel's cursor, mailbox lock, and Database share one libSQL database, because a function's filesystem doesn't last.

1. Create a libSQL database, such as on [Turso](https://turso.tech) (`turso db create email-labeller`, then `turso db show --url` and `turso db tokens create`).
2. Create a Vercel project from your copy of the repository. Set the build command to `LABELLER_HOST=vercel pnpm build`, or add `LABELLER_HOST=vercel` as an environment variable.
3. Add the environment variables from `.env`, plus `VITEHUB_AGENT_STATE_URL` and `VITEHUB_AGENT_STATE_AUTH_TOKEN` for the database, and `CRON_SECRET` (`openssl rand -hex 32`), which Vercel sends to the Schedules. Leave out the `CLOUDFLARE_*` build settings.
4. Enable Vercel Queues on the project, which [Webhooks](#webhooks) sends through.
5. Run `LABELLER_HOST=vercel pnpm vitehub database migrate` with `VITEHUB_AGENT_STATE_URL` and `VITEHUB_AGENT_STATE_AUTH_TOKEN` set to create the Webhooks deliveries table. Without `LABELLER_HOST=vercel`, the command migrates a local SQLite file instead.
6. Deploy, then connect Google from the [Console](#console).

The five-minute poll needs **Vercel Pro**, because Hobby runs a cron job at most once a day and refuses the deployment. On Hobby, turn on [instant delivery](#instant-delivery) and change the poll's `cron` in [`server/schedules/gmail.ts`](./server/schedules/gmail.ts) to once a day, such as `'30 4 * * *'`. That daily poll then renews the Gmail watch and picks up missed pushes.

### Docker

The image runs the labeller as one Node process. The Gmail cursor and lock, KV, the Database with the Connection, the separate Invocation journal (`VITEHUB_AGENT_INVOCATIONS_DATABASE_URL`, `file:.data/agent-invocations.sqlite` by default), and the Webhooks Queue live in `/app/.data`. The Schedules run on a timer inside the process. The server applies the Database migration when it starts, and any existing Invocation journal stays in place. Fill in `.env`, skipping the Cloudflare settings at the end, run `docker compose up -d`, and connect Google from the [Console](#console).

Compose pulls `ghcr.io/vite-hub/email-labeller`, binds port 3000 to localhost, and keeps `/app/.data` in the `labeller-data` volume. That image uses this repository's `labeller.config.ts` and has no origin, so the Console can't call it. Build your own with `docker compose up -d --build` after setting `LABELLER_PUBLIC_URL` in `.env` to pick up your labels and rules too. Put a reverse proxy such as Caddy in front of it for HTTPS, which instant delivery and the Console require. Run one container per mailbox, because `/app/.data` belongs to one process.

### Instant delivery

Instant delivery is optional. Without it the labeller checks Gmail every five minutes. With push, Gmail notifies the labeller about each Inbox change and new mail is labelled within seconds. A push that finds nothing new costs at most a few Durable Object requests, and none when the Worker already read past it. To turn it on:

1. In the Google Cloud project of your OAuth client, enable the **Cloud Pub/Sub API**, create a Pub/Sub topic, and let `gmail-api-push@system.gserviceaccount.com` publish to it.
2. Add an [authenticated push subscription](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions) that sends to `https://<your-domain>/_vitehub/agents/labeller/webhooks/gmail`, with `--ack-deadline=600 --min-retry-delay=10s --max-retry-delay=600s`. A push answers 503 when its sync fails or has work left, and Pub/Sub retries it.
3. Set `GMAIL_PUBSUB_TOPIC` and `GMAIL_PUBSUB_SUBSCRIPTION` to their full names (`projects/<project>/topics/<topic>` and `projects/<project>/subscriptions/<subscription>`), `GMAIL_PUBSUB_AUDIENCE` to the subscription's audience, and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to the email of its service account. Rebuild and deploy. On Vercel, redeploy. In Docker, restart the container.

The labeller starts the Gmail watch on its next poll and renews it before it expires. ViteHub rejects pushes without a valid Google-signed token and shares a mailbox lock and cursor between push and polling. If Cloudflare Access protects your domain, bypass it for the webhook path. Pub/Sub can't sign in, and the Channel checks Google's token itself.

ViteHub builds before `5178f7d` served the webhook at `/api/_vitehub/agents/labeller/webhooks/gmail`. If your subscription still sends there, deploy first, then update the subscription's push endpoint and the Access bypass path to the new URL. Keep the same audience. `gcloud pubsub subscriptions modify-push-config` sets the audience to the endpoint unless you pass `--push-auth-token-audience`. Until you change it, the five-minute poll keeps labelling new mail.

### Upgrading an existing deployment

1. Rename `PUBSUB_AUDIENCE` and `PUBSUB_SERVICE_ACCOUNT` to `GMAIL_PUBSUB_AUDIENCE` and `GMAIL_PUBSUB_SERVICE_ACCOUNT`, in `.env` and in Workers Builds if you use it.
2. Remove the old `EXECUTOR_*` and `CF_ACCESS_*` settings and the `LABELLER_ADMIN_TOKEN` secret. Use `VITEHUB_SECRET` for `/api/*`.
3. Set `GOOGLE_CLIENT_ID` as a non-secret variable, and set `GOOGLE_CLIENT_SECRET` and `VITEHUB_CONNECTIONS_KEY` as secrets. If you keep using `AI_GATEWAY_API_KEY`, set `LABELLER_GATEWAY=vercel`.
4. On Cloudflare, create the D1 database, set `CLOUDFLARE_D1_DATABASE_ID`, and create the Webhooks Queue as in [Cloudflare Workers](#cloudflare-workers).
5. Deploy, then connect Google in the [Console](#console).

## Webhooks

The labeller can tell you what it did, and when it fails, through two signed [ViteHub Webhooks](https://vitehub.dev/docs/webhooks). Each is off until you set both of its variables.

| Webhook | Variables | Events |
| --- | --- | --- |
| `mail` ([`server/webhooks/mail.ts`](./server/webhooks/mail.ts)) | `LABELLER_WEBHOOK_URL`, `LABELLER_WEBHOOK_SECRET` | `mail.labelled`, `cleanup.completed` |
| `alerts` ([`server/webhooks/alerts.ts`](./server/webhooks/alerts.ts)) | `LABELLER_ALERTS_WEBHOOK_URL`, `LABELLER_ALERTS_WEBHOOK_SECRET` | `invocation.failed`, `schedule.failed` |

Each request is a JSON `POST` with the event name in `x-vitehub-event` and an HMAC-SHA256 of the raw body, keyed with the secret, in `x-hub-signature-256` (`sha256=<hex>`), as GitHub signs its webhooks. A receiver that doesn't answer 2xx within 10 seconds gets the delivery again, up to 4 attempts. Every body has a `text` line for chat apps. `mail` bodies carry IDs and labels, never a subject, a sender, or message content.

| Event | When | Body |
| --- | --- | --- |
| `mail.labelled` | A live sync or backfill applies a label. Previews and dry-run mode send nothing. | `messageId`, `threadId`, `label`, `rule` (`null` when Jev chose), `confidence` (Jev's, `null` for a rule), `archived`, `trashed`, `text` |
| `cleanup.completed` | Cleanup moves at least one message to Trash. The counts are the messages Gmail confirmed it moved, not the matches. | `trashed`, `rules` (`[{ rule, trashed }]`), `text` |
| `invocation.failed` | The Agent fails on a message. | `agent`, `invocationId`, `error` (`{ message, code? }`), `failedAt`, `text` |
| `schedule.failed` | The poll or cleanup Schedule throws. | `schedule`, `runId`, `error` (`{ message, code? }`), `failedAt`, `text` |

An alert's `error` never carries the provider's error text, because Gmail's and Jev's errors can quote the message they were given. `error.message` is the error's code or class name and its HTTP status, such as `GMAIL_REQUEST_FAILED (HTTP 500)`. The full error goes to the server log only. `alerts` waits a minute without new failures before sending the last one, so a Gmail outage sends one alert per minute of quiet, not one per poll, with `x-vitehub-events` counting the failures.

To post into Slack, use a Slack incoming webhook URL. For Discord, add `/slack` to the end of the channel's webhook URL. Both read the `text` field. Neither checks the signature, so the secret only has to be set.

Before deploying:

- **Cloudflare:** create the Queue in [Cloudflare Workers](#cloudflare-workers), then set the variables as Worker secrets with `pnpm exec wrangler secret put LABELLER_WEBHOOK_URL --config .output/server/wrangler.json` and the same for the other three.
- **Vercel:** complete the Queues and migration steps in [Vercel](#vercel), then add the variables to the project's environment.
- **Docker:** add the variables to `.env`. The server applies the migration to its SQLite file on startup and keeps the Queue in `/app/.data`.

`pnpm vitehub webhooks` lists the webhooks and their deliveries, sends a test delivery, and sends a waiting alert now. Delivery bodies stay in the app's Database.

On Vercel, the Cron Job functions that run the poll and cleanup Schedules don't load the app's Webhooks, so only mail labelled by push or a backfill sends `mail.labelled`, only cleanup run from the Console or `/api/cleanup` sends `cleanup.completed`, and a failing Schedule sends no `schedule.failed`. Use Cloudflare or Docker if you need every event.

## Console

Open the deployed app in the [ViteHub Console](https://console.vitehub.dev) to see the Gmail Channel's sync status and skipped messages, and browse KV. Sign in, select **+** next to **Apps**, and enter your app's URL. The Console shows a line such as `VITEHUB_CONSOLE_KEY_CONSOLE_3F9A12BC=<public key>`. It's a public key. On Cloudflare, put it in `vars` in [`nitro.config.ts`](./nitro.config.ts) in place of this repository's key and deploy. On Vercel, add it as an environment variable. For Docker, put it in `.env`. Then select **Check connection**. The Console signs every call with its private key, and the app keeps only the public key.

To connect your mailbox, open **Connections**, select **Connect** on `google`, and accept Google's consent screen. Google returns to the app's `/_vitehub/connections/callback`, and the app keeps the grant. The Console never sees a token. The same section shows the account, the last refresh, and the Connection's activity, and **Revoke** disconnects it. After connecting, the first `/api/sync` can fail once and then recover on the next sync.

The **labeller** section runs the [admin actions](#admin-actions). In production the Console can't run Schedules by hand, because `console: true` leaves `invoke` off, so run **cleanup** there instead. Locally, `pnpm vitehub project info` and the other [`vitehub` commands](https://vitehub.dev/docs/development/cli) reach `pnpm dev` without a key.

## Admin actions

The admin actions are ViteHub [Operations](https://vitehub.dev/docs/console/operations) ([`server/operations.ts`](./server/operations.ts)). Each one is a Console action, a `vitehub labeller` command, and a tool of the ViteHub MCP. The same actions are also bearer-token endpoints, in [Admin API](#admin-api).

| Command | What it does |
| --- | --- |
| `vitehub labeller preview [query] --max 10` | Decides messages from a Gmail search and changes nothing. |
| `vitehub labeller sync` | Polls the Gmail Channel and waits for its current sync. |
| `vitehub labeller backfill --query <q> --max 100` | Processes one search page, or `--ids`. `--relabel` also removes managed labels the new decision didn't pick. Follows dry-run mode. |
| `vitehub labeller labels [--apply] [--hide-unmanaged]` | Plans label colors and visibility, and applies them with `--apply`. |
| `vitehub labeller cleanup --yes` | Runs cleanup now. Returns only a preview while dry-run mode is on or cleanup is off. |

Without `--url`, they run on `pnpm dev`. With `--url https://<your-domain>`, they run on the deployed app and sign the call with `VITEHUB_CONSOLE_PRIVATE_KEY_CLI`. Create that key pair with `pnpm vitehub secret console-key`, and add its `VITEHUB_CONSOLE_KEY_CLI` public key to the app as you did the Console's. The health and replay of the Gmail Channel are ViteHub's own `vitehub channels status` and `vitehub channels replay`.

## Admin API

For scripts and cron jobs that hold only a bearer token. The `POST` endpoints require `Authorization: Bearer <VITEHUB_SECRET>`. They take a JSON body, and `query` defaults to `in:inbox`.

| Endpoint | What it does |
| --- | --- |
| `GET /api/health` | Sync status, open to anyone. Returns 503 after two failed syncs in a row. With the token, it also shows the last error and the skipped messages. |
| `POST /api/preview` | Decides messages from a Gmail `query` (`max` 10 by default, up to 50) and changes nothing. |
| `POST /api/sync` | Polls the Gmail Channel and waits for its current sync. |
| `POST /api/backfill` | Processes one search page (`query`, `max` 50 by default, up to 100, `pageToken`) or up to 100 `ids`. Repeat with the returned `nextCursor` as `pageToken`. Add `relabel: true` to also remove managed labels the new decision didn't pick. Follows dry-run mode. |
| `POST /api/labels` | Plans label colors and visibility. `apply: true` applies the plan; `hideUnmanaged: true` also hides undeclared labels. |
| `POST /api/cleanup` | Runs cleanup now. Returns only a preview while dry-run mode is on or cleanup is off. |

```sh
curl -X POST https://<your-domain>/api/backfill \
  -H "authorization: Bearer $VITEHUB_SECRET" -H 'content-type: application/json' \
  -d '{"query":"in:inbox has:nouserlabels","max":100}'
```

Preview and backfill responses contain ViteHub replay counts, item IDs and statuses, `nextCursor`, and `decisions` with each message ID and the raw rule or Jev result, including confidence. They no longer return the old `add`/`remove` decision shape. Cleanup returns the upstream `applied` and `rules` result.

## Cost

- **Jev:** $0.042 per million input tokens through Vercel AI Gateway, and output is free. Jev sees a message only when no rule matches, and gets its headers, its labels, the label descriptions, and the first 1,000 characters of body, about 700 tokens. Rules cost nothing. On the author's mailbox about 650 messages a month reach Jev (2,000 arrive outside Trash, plus 30,000 GitHub bot notifications that a rule trashes), which comes to well under $0.05 a month.
- **Cloudflare:** over 30 days on the author's mailbox, the Worker averaged under 11,000 requests a day, against the free plan's 100,000. Its median request used 0.9 ms of CPU, but the 99th percentile used 133 ms. The free plan allows 10 ms per request, so plan on Workers Paid ($5 a month) if you label a lot of mail.
- **Vercel:** the five-minute poll needs Pro ($20 a month), or use instant delivery with a daily poll on Hobby. The libSQL database fits in Turso's free plan.
- **Docker:** whatever the machine costs. The container idles at about 50 MB of memory.

## Limits

- It's built for one mailbox, and needs your own Google Cloud project with an OAuth client for it.
- Polling and push use the Gmail Channel mailbox lock. The Channel owns retry and skipped-message state.
- A message that fails three syncs is skipped and listed in `/api/health`. Backfill its ID to retry.
- Changing rules or label descriptions affects new mail only. Backfill with `relabel: true` to redo old mail.
- The project pins a Nitro release candidate and a ViteHub main preview, `73eeef4`. `vite-hub` and every `@vite-hub/*` dependency in `package.json` use the same pkg.pr.new build. To move to another build, change the URLs and run `pnpm update vite-hub "@vite-hub/*"`.

## License

[MIT](./LICENSE)
