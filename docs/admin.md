# Console, CLI, and Admin API

[Back to README](../README.md)

## Console

Open the deployed app in the [ViteHub Console](https://console.vitehub.dev) to see the Gmail Channel's sync status and skipped messages, and browse KV.

### Link your app

1. Sign in, select **+** next to **Apps**, and enter your app's URL.
2. The Console shows a public key line such as `VITEHUB_CONSOLE_KEY_CONSOLE_3F9A12BC=<public key>`. Add it for your host:
   - **Cloudflare.** Set it as a Worker secret: run `pnpm exec wrangler secret put VITEHUB_CONSOLE_KEY_CONSOLE_3F9A12BC --config .output/server/wrangler.json` with your line's name, and paste the public key. The Worker reads it at once, and it stays across deploys.
   - **Vercel.** Add it as an environment variable.
   - **Docker.** Put it in `.env`.
3. Select **Check connection**. The Console signs every call with its private key, and the app keeps only the public key.

### Connect or revoke Google

Open **Connections**, select **Connect** on `google` ([`server/connections/google.ts`](../server/connections/google.ts)), and accept Google's consent screen. Google returns to the app's `/_vitehub/connections/callback`. The Connection keeps the grant encrypted in the app's Database, refreshes the access token, and records each write to Gmail. The Console never sees a token. The same section shows the account, the last refresh, and the Connection's activity. After connecting, the first `/api/sync` can fail once and then recover on the next sync.

The `gmail.modify` grant can read and change all of that mailbox's mail. The labeller only reads mail, changes labels, and moves mail to Trash when you allow it. To revoke it, select **Revoke** on the Connection in the Console, or remove the app at [myaccount.google.com/connections](https://myaccount.google.com/connections).

### Run actions from the Console

The **labeller** section runs the [admin actions](#admin-actions). In production the Console can't run Schedules by hand, because `console: true` leaves `invoke` off, so run **cleanup** there instead.

## Admin actions

The admin actions are ViteHub [Operations](https://vitehub.dev/docs/console/operations) in [`server/operations.ts`](../server/operations.ts). Each one is a Console action, a `vitehub labeller` command, and a tool of the ViteHub MCP. The same actions are also bearer-token endpoints, in [Admin API](#admin-api).

| Command | What it does |
| --- | --- |
| `vitehub labeller preview [query] --max 10` | Decides messages from a Gmail search and changes nothing. |
| `vitehub labeller sync` | Polls the Gmail Channel and waits for its current sync. |
| `vitehub labeller backfill --query <q> --max 100` | Processes one search page, or `--ids`. `--relabel` also removes managed labels the new decision didn't pick. Follows dry-run mode. |
| `vitehub labeller labels [--apply] [--hide-unmanaged]` | Plans label colors and visibility, and applies them with `--apply`. |
| `vitehub labeller cleanup --yes` | Runs [cleanup](./rules.md#cleanup) now. Previews matches if cleanup or Trash is disabled, or if dry-run is on. |

Without `--url`, these commands run on `pnpm dev`. With `--url https://<your-domain>`, they run on the deployed app and sign the call with `VITEHUB_CONSOLE_PRIVATE_KEY_CLI`. Create that key pair with `pnpm vitehub secret console-key`, and add its `VITEHUB_CONSOLE_KEY_CLI` public key to the app as you did the Console's.

The health and replay of the Gmail Channel are ViteHub's own `vitehub channels status` and `vitehub channels replay`.

## Admin API

For scripts and cron jobs that hold only a bearer token. The `POST` endpoints require `Authorization: Bearer <VITEHUB_SECRET>`. They take a JSON body, and `query` defaults to `in:inbox`.

| Endpoint | What it does |
| --- | --- |
| `GET /api/health` | Sync status, open to anyone. Returns 503 after two failed syncs in a row. With the token, it also shows the last error and the skipped messages. |
| `POST /api/preview` | Decides messages from a Gmail `query` (`max` 10 by default, up to 50) and changes nothing. |
| `POST /api/sync` | Polls the Gmail Channel and waits for its current sync. |
| `POST /api/backfill` | Processes one search page (`query`, `max` 50 by default, up to 100, `pageToken`) or up to 100 `ids`. Repeat with the returned `nextCursor` as `pageToken`. Add `relabel: true` to also remove managed labels the new decision didn't pick. Follows dry-run mode. |
| `POST /api/labels` | Plans label colors and visibility. `apply: true` applies the plan; `hideUnmanaged: true` also hides undeclared labels. |
| `POST /api/cleanup` | Runs [cleanup](./rules.md#cleanup) now. Previews matches if cleanup or Trash is disabled, or if dry-run is on. |

```sh
curl -X POST https://<your-domain>/api/backfill \
  -H "authorization: Bearer $VITEHUB_SECRET" -H 'content-type: application/json' \
  -d '{"query":"in:inbox has:nouserlabels","max":100}'
```

Preview and backfill responses contain ViteHub replay counts, item IDs and statuses, `nextCursor`, and `decisions` with each message ID and the raw rule or Jev result, including confidence. They no longer return the old `add`/`remove` decision shape. Cleanup returns the upstream `applied` and `rules` result.
