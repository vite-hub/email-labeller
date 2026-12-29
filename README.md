<h1>
  <img src="./.github/banner.svg" alt="Email labeller: labels new Gmail with your rules first and Jev for the rest" width="100%">
</h1>

[![Built with ViteHub](https://comark-ui.onmax.me/badge.svg?label=built%20with&value=ViteHub&icon=package)](https://vitehub.dev)
[![Labels with Jev](https://comark-ui.onmax.me/badge.svg?label=labels%20with&value=Jev)](https://typesafe.ai)
[![Check](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=vite-hub%2Femail-labeller&workflow=check.yml&icon=github)](https://github.com/vite-hub/email-labeller/actions/workflows/check.yml)
[![version](https://comark-ui.onmax.me/badge.svg?label=version&value=0.1.0)](./package.json)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

Email labeller labels new Gmail Inbox messages on Cloudflare Workers, Vercel, or Docker. Your rules run first. When no rule matches, [Jev](https://typesafe.ai), TypeSafe's classification model, picks one of your labels from their descriptions. Rules can also archive, mark as read, star, or trash, and a daily cleanup trashes old labelled mail. It starts in dry-run mode and changes nothing in Gmail until you turn that off.

[How it works](#how-it-works) · [What it uses](#what-it-uses) · [Setup](#setup) · [Labels and rules](#labels-and-rules) · [Environment](#environment) · [Deploy](./docs/deploy.md) · [Rules](./docs/rules.md) · [Admin](./docs/admin.md) · [Webhooks](./docs/webhooks.md)

An independent project by [@onmax](https://github.com/onmax), built on [ViteHub](https://vitehub.dev).

## How it works

1. Every 5 minutes, or within seconds with [Gmail push](./docs/deploy.md#instant-delivery), the Gmail Channel reads new Inbox mail through a ViteHub [Connection](https://vitehub.dev/docs/connections) in [`server/connections/google.ts`](./server/connections/google.ts).
2. Rules run in order and the first match wins. When no rule matches, Jev reads the headers, current labels, and a plain-text body snippet, then picks a label.
3. In live mode, the labeller applies the label and rule actions, then saves the history cursor.
4. Daily at 04:00 UTC, cleanup trashes labelled mail older than its configured age.

## What it uses

| ViteHub primitive | Where |
| --- | --- |
| [Agent](https://vitehub.dev/docs/agents) and the `labeller` [preset](https://vitehub.dev/docs/presets) | [`server/agents/labeller.ts`](./server/agents/labeller.ts) extends the preset with your [`labeller.config.ts`](./labeller.config.ts). |
| [Channels](https://vitehub.dev/docs/channels) | The Gmail Channel reads new Inbox mail by polling and, optionally, by push. |
| [Connections](https://vitehub.dev/docs/connections) | [`server/connections/google.ts`](./server/connections/google.ts) holds the Gmail OAuth grant, encrypted in the Database. |
| [Gateways](https://vitehub.dev/docs/gateways) | Jev runs through TypeSafe, Vercel AI Gateway, or Cloudflare AI Gateway (`LABELLER_GATEWAY`). |
| [Schedule](https://vitehub.dev/docs/schedule) | [`server/schedules/gmail.ts`](./server/schedules/gmail.ts) polls every 5 minutes, and [`server/schedules/cleanup.ts`](./server/schedules/cleanup.ts) cleans up daily. |
| [Webhooks](https://vitehub.dev/docs/webhooks) and [Queue](https://vitehub.dev/docs/queue) | [`server/webhooks/mail.ts`](./server/webhooks/mail.ts) and [`server/webhooks/alerts.ts`](./server/webhooks/alerts.ts) send signed events through a Queue. |
| [Database](https://vitehub.dev/docs/database) and [KV](https://vitehub.dev/docs/kv) | D1, libSQL, or SQLite files, per host. See [state per host](./docs/deploy.md#state-per-host). |
| [Env](https://vitehub.dev/docs/env) and Operations | [`vite.config.ts`](./vite.config.ts) declares the Server Env, and [`server/operations.ts`](./server/operations.ts) the admin actions for the Console and the `vitehub` CLI. |

## Setup

This path deploys to Cloudflare Workers, the main host. You need Node.js 24.15+, pnpm, a Google Cloud project, a [TypeSafe](https://typesafe.ai) API key or another [Jev gateway](./docs/deploy.md#jev-gateway), and a Cloudflare account. For Vercel, Docker, or local testing, see [`docs/deploy.md`](./docs/deploy.md).

1. **Copy and install.** Select **Use this template** on GitHub, or copy it without the Git history:

   ```sh
   npx giget@latest gh:vite-hub/email-labeller my-labeller
   cd my-labeller
   corepack enable
   pnpm install --frozen-lockfile
   cp .env.example .env
   ```

2. **Create a Google Cloud OAuth client.** In the [Google Cloud console](https://console.cloud.google.com), create or pick a project and enable the **Gmail API**. In Google Auth Platform, choose **External** if you're setting up a new consent screen. Under **Data Access**, check that `https://www.googleapis.com/auth/gmail.modify` is listed and add it if missing, even for a published app. Under **Audience**, select **Publish app** unless the app is already **In production**. Skip test users: in Testing, Google expires refresh tokens after seven days. Under **Clients**, create a **Web application** client with the redirect URI `https://<your-domain>/_vitehub/connections/callback`, plus `http://127.0.0.1:4799/callback` if you also connect locally.

3. **Fill in `.env`.** Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TYPESAFE_API_KEY`, a generated `VITEHUB_CONNECTIONS_KEY`, and a generated `VITEHUB_SECRET`. Keep a copy of `VITEHUB_CONNECTIONS_KEY`, because a new key means connecting Google again. Generator commands and all options are in [`.env.example`](./.env.example).

4. **Create Cloudflare resources.** Before running these commands, set `CLOUDFLARE_ACCOUNT_ID` in `.env` and export the same account ID in your shell so all three commands target that account:

   ```sh
   pnpm exec wrangler kv namespace create email-labeller
   pnpm exec wrangler d1 create email-labeller
   pnpm vitehub provision run --host cloudflare
   ```

   Save the resulting `CLOUDFLARE_KV_NAMESPACE_ID` and `CLOUDFLARE_D1_DATABASE_ID` in `.env`, and set `CLOUDFLARE_WORKER_DOMAIN` if you're using a custom domain.

5. **Build, set secrets, and deploy.**

   ```sh
   pnpm build
   pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET --config .output/server/wrangler.json
   pnpm exec wrangler secret put VITEHUB_CONNECTIONS_KEY --config .output/server/wrangler.json
   pnpm exec wrangler secret put TYPESAFE_API_KEY --config .output/server/wrangler.json   # or your gateway's key
   pnpm exec wrangler secret put VITEHUB_SECRET --config .output/server/wrangler.json
   pnpm run deploy
   ```

6. **Link the Console and connect Google.** Add your deployed URL in the [ViteHub Console](https://console.vitehub.dev), set the line it shows, such as `VITEHUB_CONSOLE_KEY_CONSOLE_3F9A12BC=<public key>`, as a Worker secret (`pnpm exec wrangler secret put VITEHUB_CONSOLE_KEY_CONSOLE_3F9A12BC --config .output/server/wrangler.json` with your name, then paste the key), and select **Check connection**. Open **Connections**, select **Connect** on `google`, and accept the consent screen. On Google's unverified-app warning, choose **Advanced**, then **Go to `<app>` (unsafe)**.

7. **Preview, then turn off dry-run.** Run **preview** from the Console's **labeller** section or via [CLI or API](./docs/admin.md). Once the decisions look right, set `LABELLER_DRY_RUN=false` in `.env`, rebuild, and run `pnpm run deploy`. Polling starts after you connect Google and advances Gmail's cursor even in dry-run mode. Use [backfill](./docs/admin.md#admin-actions) after going live to process mail that polling already covered during dry-run.

## Labels and rules

Edit [`labeller.config.ts`](./labeller.config.ts) to define your labels, rules, and cleanup schedule:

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
    promotions: { hasLabel: 'CATEGORY_PROMOTIONS', from: ['/<deals@/i', '/<offers@/i'], header: { 'list-unsubscribe': '/./' }, label: 'Promotions' },
  },
  cleanup: {
    promotions: { label: 'Promotions', olderThan: 14 }, // days
  },
} satisfies Pick<LabellerOptions, 'labels' | 'rules' | 'cleanup'>
```

Three settings guard Gmail, and all start in the safe position:

| Setting | Default | Set it to |
| --- | --- | --- |
| `LABELLER_DRY_RUN` | `true` | `false` to apply decisions. While it's `true`, nothing changes in Gmail. |
| `LABELLER_TRASH_ENABLED` | `false` | `true` to let rules with `trash: true` and cleanup move mail to Trash. Otherwise those rules still label and cleanup only previews. |
| `LABELLER_CLEANUP_ENABLED` | `false` | `true` to run the daily cleanup when dry-run is off. Cleanup also requires Trash to be enabled to move mail. |

## Environment

[`.env.example`](./.env.example) lists each value with how to generate it. The build reads the Cloudflare values; set the secrets on the Worker with `wrangler secret put`.

| Name | What it unlocks | Required |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The OAuth client of the `google` Connection. | Yes |
| `VITEHUB_CONNECTIONS_KEY` | Encrypts the stored Gmail grant. A new key means connecting Google again. | Yes |
| `VITEHUB_SECRET` | The bearer token of the `/api/*` admin routes. | Yes |
| `LABELLER_GATEWAY` | `typesafe` (default), `vercel`, or `cloudflare`. See [Jev gateway](./docs/deploy.md#jev-gateway). | No |
| `TYPESAFE_API_KEY` | Jev through TypeSafe, or through Cloudflare AI Gateway. | With `typesafe` or `cloudflare` |
| `AI_GATEWAY_API_KEY` | Jev through Vercel AI Gateway. On Vercel, the project's OIDC token works without it. | With `vercel` off Vercel |
| `CLOUDFLARE_AI_GATEWAY_ID`, `CLOUDFLARE_AI_GATEWAY_TOKEN` | The Cloudflare AI Gateway, and its token when it requires authentication. | With `cloudflare` |
| `LABELLER_DRY_RUN`, `LABELLER_TRASH_ENABLED`, `LABELLER_CLEANUP_ENABLED` | Changes in Gmail. See the table above. | No |
| `LABELLER_MIN_CONFIDENCE` | The lowest Jev confidence that applies a label, `0.6` by default. | No |
| `LABELLER_BODY_LIMIT` | Characters of each body that Jev reads, `1000` by default. | No |
| `LABELLER_WEBHOOK_URL`, `LABELLER_WEBHOOK_SECRET` | Signed `mail.labelled` and `cleanup.completed` events. See [Webhooks](./docs/webhooks.md). | No |
| `LABELLER_ALERTS_WEBHOOK_URL`, `LABELLER_ALERTS_WEBHOOK_SECRET` | Signed `invocation.failed` and `schedule.failed` alerts. | No |
| `GMAIL_PUBSUB_TOPIC`, `GMAIL_PUBSUB_SUBSCRIPTION`, `GMAIL_PUBSUB_AUDIENCE`, `GMAIL_PUBSUB_SERVICE_ACCOUNT` | Labels new mail within seconds. See [Instant delivery](./docs/deploy.md#instant-delivery). | No |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`, `CLOUDFLARE_D1_DATABASE_ID` | The Worker's account, KV namespace, and D1 database. | Cloudflare |
| `CLOUDFLARE_WORKER_DOMAIN` | A custom domain in place of `workers.dev`. | No |
| `VITEHUB_AGENT_STATE_URL`, `VITEHUB_AGENT_STATE_AUTH_TOKEN` | The libSQL database for the Gmail cursor and the Database. | Vercel |
| `CRON_SECRET` | Signs Vercel Cron Jobs calls to the Schedules. | Vercel |
| `LABELLER_PUBLIC_URL` | The HTTPS origin of the container, read at build time. The Console needs it. | Docker |
| `VITEHUB_CONSOLE_KEY_CONSOLE_<ID>` | The public key of your [Console](https://console.vitehub.dev) link, from the line the Console shows when you link the app. On Cloudflare, set it as a Worker secret. | For the Console |

## Docs

| Doc | Covers |
| --- | --- |
| [`docs/deploy.md`](./docs/deploy.md) | Jev gateways, Cloudflare details, CI deploys, Vercel, Docker, local testing, Gmail push, upgrades, cost, and limits. |
| [`docs/rules.md`](./docs/rules.md) | Rule and match syntax, actions, Jev settings, colors, cleanup, and syncing labels. |
| [`docs/admin.md`](./docs/admin.md) | ViteHub Console, `vitehub labeller` CLI commands, and the `/api/*` Admin API. |
| [`docs/webhooks.md`](./docs/webhooks.md) | Signed `mail` and `alerts` webhooks, payloads, Slack and Discord setup, and Vercel caveats. |

## License

[MIT](./LICENSE)
