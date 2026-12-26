# Deploy

[Back to README](../README.md)

## State per host

ViteHub owns Gmail parsing, history, retries, and message actions. Storage depends on `LABELLER_HOST`:

| Component | Cloudflare (`cloudflare`, default) | Vercel (`vercel`) | Docker (`node`) |
| --- | --- | --- | --- |
| Gmail cursor and mailbox lock | SQLite Durable Object | Remote libSQL database | SQLite file in `/app/.data` (`file:.data/agent-state.db`) |
| App Database (Connection grant, webhook deliveries) | D1 (`email-labeller`) | Same libSQL database | SQLite file in `/app/.data` (`file:.data/database.db`) |
| Schedules (5-minute poll, 04:00 UTC cleanup) | Cron Triggers | Vercel Cron Jobs | Timer inside the Node process |
| Webhooks Queue | Cloudflare Queues | Vercel Queues | Local queue in `/app/.data` |
| Invocation journal | App Database (D1) | App Database (libSQL) by default | Separate SQLite file (`VITEHUB_AGENT_INVOCATIONS_DATABASE_URL`, `file:.data/agent-invocations.sqlite` by default) |

Invocation journal records hold metadata such as statuses and timings, never mail content or raw provider errors. Admin previews and backfills write no journal records.

## Jev gateway

`LABELLER_GATEWAY` picks the [ViteHub AI gateway](https://vitehub.dev/docs/gateways/configure) that Jev runs through. Each one reads its own keys:

| `LABELLER_GATEWAY` | Jev model | Set |
| --- | --- | --- |
| `typesafe` (default) | `jev-latest` | `TYPESAFE_API_KEY` from [typesafe.ai](https://typesafe.ai). |
| `vercel` | [`typesafe-ai/jev`](https://vercel.com/ai-gateway/models/jev) | `AI_GATEWAY_API_KEY`. On Vercel, the project's OIDC token (`VERCEL_OIDC_TOKEN`) works without a key. |
| `cloudflare` | `jev-latest` | `TYPESAFE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_AI_GATEWAY_ID`, plus `CLOUDFLARE_AI_GATEWAY_TOKEN` if the gateway requires authentication. The gateway needs a [custom provider](https://vitehub.dev/docs/gateways/configure#typesafe-through-cloudflare-ai-gateway) with the slug `typesafe` and the base URL `https://api.typesafe.ai`. |

TypeSafe directly is the simplest. The AI Gateways add their own logs, rate limits, and billing.

## Try it locally

Add `http://127.0.0.1:4799/callback` to your Google OAuth client's authorized redirect URIs. Start the dev server with `pnpm dev`. In another terminal, connect your mailbox once and preview what the labeller would do to your Inbox. Open the sign-in URL the connect command prints and accept Google's consent screen. Preview never changes Gmail:

```sh
pnpm vitehub connections connect google --port 4799
pnpm vitehub labeller preview 'in:inbox' --max 10
```

Locally, `pnpm vitehub project info` and the other [`vitehub` commands](https://vitehub.dev/docs/development/cli) reach `pnpm dev` without a key.

## Cloudflare Workers

The primary setup path is in [README.md](../README.md#setup). Additional details for Cloudflare:

- **D1 migrations.** The `google` Connection creates its tables on first use, and `pnpm run deploy` applies pending Webhooks migrations in [`server/databases/default/migrations`](../server/databases/default/migrations).
- **Manual Queue creation.** Instead of `pnpm vitehub provision run --host cloudflare`, you can run `pnpm exec wrangler queues create email-labeller-queue--766974656875622d776562686f6f6b73`. After a build, `queues.producers` in `.output/server/wrangler.json` lists this name.
- **Settings and secrets.** The build copies non-secret settings from `.env` into the Worker config via [`nitro.config.ts`](../nitro.config.ts), so rebuild and redeploy after changing them. Secrets stay on the Worker across deploys. Each `wrangler secret put` also redeploys the Worker's current code.
- **Deploy checks.** `pnpm run deploy` ([`scripts/deploy.mjs`](../scripts/deploy.mjs)) refuses a build without `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`, `GOOGLE_CLIENT_ID`, or the D1 database, stops when the Queue doesn't exist or Wrangler can't check it, and applies pending D1 migrations before deploying.
- **Worker location.** `pnpm run deploy` reads the region of your D1 database and asks Cloudflare to run the Worker next to it, because each message needs many database calls in sequence. Set `placement` under `cloudflare.wrangler` in [`nitro.config.ts`](../nitro.config.ts) to choose another [location](https://developers.cloudflare.com/workers/configuration/placement/). Cron Triggers ignore it.
- **First sync.** Until you connect Google, `/api/health` reports failed syncs. Use [backfill](./admin.md#admin-api) for mail that arrived before the first Channel poll.

### Automated deploys

- **Workers Builds.** Connect the repository with the build command `pnpm build && pnpm typecheck` and the deploy command `pnpm run deploy`. Build variables are separate from `.env`, so add the non-secret settings under **Settings → Builds** and update them whenever you add or rename a setting.
- **GitHub Actions.** Add the non-secret settings as repository variables, a `CLOUDFLARE_API_TOKEN` secret, and `DEPLOY_ENABLED=true`. See [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml).

Unset `LABELLER_*` variables fall back to their safe defaults, so set `LABELLER_DRY_RUN=false` there too.

## Vercel

Vercel Functions have no persistent filesystem, so the Gmail Channel's cursor, mailbox lock, and Database share one remote libSQL database.

1. Create a libSQL database, such as on [Turso](https://turso.tech) (`turso db create email-labeller`, then `turso db show --url` and `turso db tokens create`).
2. Create a Vercel project from your copy of the repository. Set the build command to `LABELLER_HOST=vercel pnpm build`, or add `LABELLER_HOST=vercel` as an environment variable.
3. Add the environment variables from `.env`, plus `VITEHUB_AGENT_STATE_URL` and `VITEHUB_AGENT_STATE_AUTH_TOKEN` for the database, and `CRON_SECRET` (`openssl rand -hex 32`), which Vercel sends to the Schedules. Leave out the `CLOUDFLARE_*` build settings.
4. Enable Vercel Queues on the project, which [Webhooks](./webhooks.md) sends through.
5. Run `LABELLER_HOST=vercel pnpm vitehub database migrate` with `VITEHUB_AGENT_STATE_URL` and `VITEHUB_AGENT_STATE_AUTH_TOKEN` set to create the Webhooks deliveries table. Without `LABELLER_HOST=vercel`, the command migrates a local SQLite file instead.
6. Deploy, then connect Google from the [Console](./admin.md#console).

The five-minute poll needs **Vercel Pro**, because Hobby runs a cron job at most once a day and refuses the deployment. On Hobby, turn on [instant delivery](#instant-delivery) and change the poll's `cron` in [`server/schedules/gmail.ts`](../server/schedules/gmail.ts) to once a day, such as `'30 4 * * *'`. That daily poll then renews the Gmail watch and picks up missed pushes.

## Docker

The image runs one Node process, applies pending Database migrations on startup, and leaves any existing Invocation journal in place. [`compose.yaml`](../compose.yaml) pulls `ghcr.io/vite-hub/email-labeller`, binds port 3000 to localhost, and keeps `/app/.data` in the `labeller-data` volume. That prebuilt image uses this repository's `labeller.config.ts` and has no origin, so the Console can't call it.

1. Fill in `.env`, skipping the Cloudflare settings at the end, and set `LABELLER_PUBLIC_URL` to your HTTPS origin.
2. Build and start your own image with `docker compose up -d --build` so it includes your public origin and configuration.
3. Put a reverse proxy such as Caddy in front of port 3000 for HTTPS, which instant delivery and the Console require.
4. Connect Google from the [Console](./admin.md#console).

Run one container per mailbox, because `/app/.data` belongs to one process.

## Instant delivery

Instant delivery is optional. Without it, the labeller checks Gmail every five minutes. With push, Gmail notifies the labeller about each Inbox change and new mail is labelled within seconds. A push that finds nothing new costs at most a few Durable Object requests, and none when the Worker already read past it.

1. In the Google Cloud project of your OAuth client, enable the **Cloud Pub/Sub API**, create a Pub/Sub topic, and let `gmail-api-push@system.gserviceaccount.com` publish to it.
2. Add an [authenticated push subscription](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions) that sends to `https://<your-domain>/_vitehub/agents/labeller/webhooks/gmail`, with `--ack-deadline=600 --min-retry-delay=10s --max-retry-delay=600s`. A push answers 503 when its sync fails or has work left, and Pub/Sub retries it.
3. Set `GMAIL_PUBSUB_TOPIC` and `GMAIL_PUBSUB_SUBSCRIPTION` to their full names (`projects/<project>/topics/<topic>` and `projects/<project>/subscriptions/<subscription>`), `GMAIL_PUBSUB_AUDIENCE` to the subscription's audience, and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to the email of its service account. Rebuild and deploy. On Vercel, redeploy. In Docker, restart the container.

The labeller starts the Gmail watch on its next poll and renews it before it expires. ViteHub rejects pushes without a valid Google-signed token and shares a mailbox lock and cursor between push and polling. If Cloudflare Access protects your domain, bypass it for the webhook path. Pub/Sub can't sign in, and the Channel checks Google's token itself.

## Upgrading an existing deployment

1. Rename `PUBSUB_AUDIENCE` and `PUBSUB_SERVICE_ACCOUNT` to `GMAIL_PUBSUB_AUDIENCE` and `GMAIL_PUBSUB_SERVICE_ACCOUNT`, in `.env`, Workers Builds, or GitHub repository variables if you deploy through GitHub Actions.
2. Set `GOOGLE_CLIENT_ID` as a non-secret variable, and set `GOOGLE_CLIENT_SECRET` and `VITEHUB_CONNECTIONS_KEY` as secrets. If you use the bearer API, set the `VITEHUB_SECRET` secret before deploying and keep `LABELLER_ADMIN_TOKEN` in place for the old deployment. If you keep using `AI_GATEWAY_API_KEY`, set `LABELLER_GATEWAY=vercel`.
3. On Cloudflare, create the D1 database, set `CLOUDFLARE_D1_DATABASE_ID`, and create the Webhooks Queue as in [Cloudflare Workers](#cloudflare-workers). On Vercel, enable Vercel Queues and run the libSQL migration as in [Vercel](#vercel).
4. Deploy and connect Google in the [Console](./admin.md#console). Once the upgraded app is live, switch bearer API clients to `VITEHUB_SECRET` and verify that a sync succeeds. If you use the bearer API, verify with `POST /api/sync` using the new token.
5. After verifying the cutover, remove the old `EXECUTOR_*` and `CF_ACCESS_*` settings and the `LABELLER_ADMIN_TOKEN` secret. Don't delete old Cloudflare secrets earlier: `wrangler secret delete` takes effect immediately on the running Worker.
6. If your Pub/Sub push subscription still points to the old `/api/_vitehub/agents/labeller/webhooks/gmail` path, update its push endpoint and any Cloudflare Access bypass path to `/_vitehub/agents/labeller/webhooks/gmail` after deploying. Keep the same audience. `gcloud pubsub subscriptions modify-push-config` sets the audience to the endpoint unless you pass `--push-auth-token-audience`. Until you change it, the five-minute poll keeps labelling new mail.

## Cost

- **Jev.** $0.042 per million input tokens through Vercel AI Gateway, and output is free. Jev sees a message only when no rule matches, and gets its headers, its labels, the label descriptions, and the first 1,000 characters of body, about 700 tokens. Rules cost nothing. On the author's mailbox about 650 messages a month reach Jev (2,000 arrive outside Trash, plus 30,000 GitHub bot notifications that a rule trashes), which comes to well under $0.05 a month.
- **Cloudflare.** Over 30 days on the author's mailbox, the Worker averaged under 11,000 requests a day, against the free plan's 100,000. Its median request used 0.9 ms of CPU, but the 99th percentile used 133 ms. The free plan allows 10 ms per request, so plan on Workers Paid ($5 a month) if you label a lot of mail.
- **Vercel.** The five-minute poll needs Pro ($20 a month), or use instant delivery with a daily poll on Hobby. The libSQL database fits in Turso's free plan.
- **Docker.** Whatever the machine costs. The container idles at about 50 MB of memory.

## Limits

- Built for one mailbox, and needs your own Google Cloud project with an OAuth client for it.
- Polling and push use the Gmail Channel mailbox lock. The Channel owns retry and skipped-message state.
- A message that fails three syncs is skipped and listed in `/api/health`. Backfill its ID to retry.
- Changing rules or label descriptions affects new mail only. Backfill with `relabel: true` to redo old mail.
- The project pins a Nitro release candidate and a ViteHub main preview, `73eeef4`. `vite-hub` and every `@vite-hub/*` dependency in [`package.json`](../package.json) use the same pkg.pr.new build. To move to another build, change the URLs and run `pnpm update vite-hub "@vite-hub/*"`.
