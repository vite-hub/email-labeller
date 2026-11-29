<h1>
  <img src="./.github/banner.svg" alt="Email labeller: labels new Gmail with your rules first and Jev for the rest" width="100%">
</h1>

[![Built with ViteHub](https://comark-ui.onmax.me/badge.svg?label=built%20with&value=ViteHub&icon=package)](https://vitehub.dev)
[![Labels with Jev](https://comark-ui.onmax.me/badge.svg?label=labels%20with&value=Jev)](https://typesafe.ai)
[![Check](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=vite-hub%2Femail-labeller&workflow=check.yml&icon=github)](https://github.com/vite-hub/email-labeller/actions/workflows/check.yml)
[![version](https://comark-ui.onmax.me/badge.svg?label=version&value=0.1.0)](./package.json)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

Email labeller labels new Gmail Inbox messages on Cloudflare Workers, Vercel, or Docker. Your rules run first. When no rule matches, [Jev](https://typesafe.ai), TypeSafe's classification model, picks one of your labels from their descriptions. Rules can also archive, mark as read, star, or trash, and a daily cleanup trashes old labelled mail. It starts in dry-run mode and changes nothing in Gmail until you turn that off.

[How it works](#how-it-works) · [Setup](#setup) · [Labels and rules](#labels-and-rules) · [Deploy](./docs/deploy.md) · [Rules](./docs/rules.md) · [Admin](./docs/admin.md) · [Webhooks](./docs/webhooks.md)

An independent project by [@onmax](https://github.com/onmax), built on [ViteHub](https://vitehub.dev).

## How it works

1. Every 5 minutes, or within seconds with [Gmail push](./docs/deploy.md#instant-delivery), the Gmail Channel reads new Inbox mail through a ViteHub [Connection](https://vitehub.dev/docs/connections) in [`server/connections/google.ts`](./server/connections/google.ts).
2. Rules run in order and the first match wins. When no rule matches, Jev reads the headers, current labels, and a plain-text body snippet, then picks a label.
3. In live mode, the labeller applies the label and rule actions, then saves the history cursor.
4. Daily at 04:00 UTC, cleanup trashes labelled mail older than its configured age.

## Setup

This path deploys to Cloudflare Workers, the main host. You need Node.js 24.15+, pnpm, a Google Cloud project, a [TypeSafe](https://typesafe.ai) API key or another [Jev gateway](./docs/deploy.md#jev-gateway), and a Cloudflare account. For Vercel, Docker, or local testing, see [`docs/deploy.md`](./docs/deploy.md).

1. **Clone and install.** Select **Use this template** on GitHub or clone the repository, then run:

   ```sh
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

6. **Link the Console and connect Google.** Add your deployed URL in the [ViteHub Console](https://console.vitehub.dev), replace the `VITEHUB_CONSOLE_KEY_*` var in [`nitro.config.ts`](./nitro.config.ts) with the public key it shows, and redeploy. Open **Connections**, select **Connect** on `google`, and accept the consent screen. On Google's unverified-app warning, choose **Advanced**, then **Go to `<app>` (unsafe)**.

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
    promotions: { hasLabel: 'CATEGORY_PROMOTIONS', label: 'Promotions' },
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

## Docs

| Doc | Covers |
| --- | --- |
| [`docs/deploy.md`](./docs/deploy.md) | Jev gateways, Cloudflare details, CI deploys, Vercel, Docker, local testing, Gmail push, upgrades, cost, and limits. |
| [`docs/rules.md`](./docs/rules.md) | Rule and match syntax, actions, Jev settings, colors, cleanup, and syncing labels. |
| [`docs/admin.md`](./docs/admin.md) | ViteHub Console, `vitehub labeller` CLI commands, and the `/api/*` Admin API. |
| [`docs/webhooks.md`](./docs/webhooks.md) | Signed `mail` and `alerts` webhooks, payloads, Slack and Discord setup, and Vercel caveats. |

## License

[MIT](./LICENSE)
