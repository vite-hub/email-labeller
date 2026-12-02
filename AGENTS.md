# Email labeller

A ViteHub template that labels one Gmail mailbox. It builds as a Cloudflare Worker (the default), for Vercel (`LABELLER_HOST=vercel`), and as a Docker image (`LABELLER_HOST=node`). It calls the Gmail API through the ViteHub Connection `google` (`server/connections/google.ts`), whose encrypted grant lives in the Database (D1 `email-labeller` on Cloudflare, `CLOUDFLARE_D1_DATABASE_ID`), sealed with `VITEHUB_CONNECTIONS_KEY`. The OAuth client is `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Rules run first and Jev labels the rest, through the gateway in `LABELLER_GATEWAY`. The deployed app is at `https://$CLOUDFLARE_WORKER_DOMAIN` from `.env`. `template.json` lists the ViteHub primitives the template claims for vite-hub/vitehub's template catalog; keep it in step when you add or drop one.

## Rules

- Jev decides labels. Never pick labels by hand. If Jev gets something wrong, improve the label descriptions in `labeller.config.ts`, deploy, and backfill the affected messages with `relabel: true`. `api preview` shows Jev's choice and probability for each message.
- Change Gmail through the Worker's admin actions (the `api` endpoints below, or the `vitehub labeller` Operations), not directly. They apply the same rules and Jev as production.
- Gmail allows a limited number of API calls per minute, shared with the live Worker. Send work in batches and wait when you get a 403.
- Run `pnpm run doctor` before pushing; CI fails on any vite-doctor warning. It reads `.vitehub/`, so build first.
- Only the routes in `server/api/` get auto-imports: the `unimport` plugin in `vite.config.ts` lists each name (H3, ViteHub, and `server/lib` helpers). Every other server file keeps its import lines. ViteHub bundles the Schedules, the Agent, the Connection, and everything they load into the Vercel Schedule functions itself, outside Vite, so an auto-import there builds but throws a ReferenceError when the cron runs; the `vitehub` CLI loads `server/operations.ts` in Node. `pnpm typecheck` gives the globals in `server/auto-imports.d.ts` only to `server/api/tsconfig.json`, so a missing import elsewhere fails it. After changing the list, build and commit the regenerated `server/auto-imports.d.ts`; CI fails when a build changes it.

## Running it

- `.env` (gitignored) has the production settings and `VITEHUB_SECRET`, the bearer token for `/api/*`.
- To deploy by hand, run `pnpm build && pnpm run deploy` after loading `.env`. `wrangler versions upload --config .output/server/wrangler.json` checks Worker startup without going live.
- After upgrading ViteHub, check Worker startup with `wrangler versions upload`. With the D1 binding, ViteHub writes the Agent Invocation journal to D1 (metadata only, no mail content). Without it, it falls back to Worker memory, and if that fallback regresses, startup fails because libsql rejects `file:` URLs. D1 also stores each Webhooks delivery with its body, in `vitehub_webhook_deliveries`; the bodies hold message and thread IDs and labels, never mail content.
- The Database has migrations: `server/databases/default/migrations` creates the Webhooks deliveries table (the Connection still creates its own tables on first use). `pnpm run deploy` applies them to D1 before `wrangler deploy` and stops when the Webhooks Queue (`email-labeller-queue--766974656875622d776562686f6f6b73`, the hex of `vitehub-webhooks`) doesn't exist. After changing a Database schema, run `pnpm vitehub database generate --name <change>` and commit the result.
- Webhooks: `mail` sends `mail.labelled` and `cleanup.completed` to `LABELLER_WEBHOOK_URL`, and `alerts` sends `invocation.failed` and `schedule.failed` to `LABELLER_ALERTS_WEBHOOK_URL`, each signed with its `*_SECRET` Worker secret. Each is off while its variables are unset. `vitehub webhooks deliveries` shows what went out.
- When the Connection loses its grant (Google revoked it, or `VITEHUB_CONNECTIONS_KEY` changed), every sync fails and `/api/health` returns 503. The mailbox owner reconnects it in person: console.vitehub.dev → the app → Connections → google → Reconnect. Never rotate `VITEHUB_CONNECTIONS_KEY` without telling them.

## Common tasks

```sh
set -a; . ./.env; set +a
url="https://${CLOUDFLARE_WORKER_DOMAIN:?set it in .env}"
api() { curl -s -X POST "$url/api/$1" -H "authorization: Bearer $VITEHUB_SECRET" -H 'content-type: application/json' -d "${2:-{\}}"; }

curl -s "$url/api/health" -H "authorization: Bearer $VITEHUB_SECRET"  # 503 while sync fails; shows the error and skipped messages
api sync                                                       # repeat while it returns "more": true
api preview  '{"query":"in:inbox","max":10}'                 # read-only
api backfill '{"query":"in:inbox has:nouserlabels","max":100}' # repeat with pageToken
api backfill '{"ids":["..."],"relabel":true}'                  # let Jev redo labels
api cleanup                                                    # trash old labelled mail
```

See `README.md` for setup, rules syntax, and deployment.

## This repository's deployment

vite-hub/email-labeller itself runs at https://email-labeller.onmax.me and labels Maxi's Gmail, through the `vercel` gateway (`typesafe-ai/jev` on Vercel AI Gateway), live, with trash and cleanup enabled. In a copy of the template, delete this section and the `VITEHUB_CONSOLE_KEY_CONSOLE_69E3AECB` var in `nitro.config.ts`.

- Executor (`tools.gmail.gmail.users.*`) gives agents direct Gmail access, but only for reads. The app itself doesn't use Executor.
- Cloudflare (Executor `tools.cloudflare`) manages Worker secrets. Secret values can't be read back. To rotate the token, set a new `VITEHUB_SECRET` on the Worker, then update `.env`.
- Cloudflare Workers Builds deploys every push to `main` with `pnpm build && pnpm typecheck`, then `pnpm run deploy`. It doesn't read `.env`: its settings are the build variables under Settings → Builds on the `email-labeller` Worker. When you add or rename a setting in `nitro.config.ts`, change it there too. `scripts/deploy.mjs` refuses a build without `GOOGLE_CLIENT_ID` or a D1 `database_id`. The GitHub Actions deploy is skipped (`DEPLOY_ENABLED` is off).
- console.vitehub.dev signs its calls to `POST /_vitehub/rpc`. Its **labeller** section runs the admin Operations in `server/operations.ts`, and **Connections** shows the `google` grant and its write activity. The Worker checks them with the public key of Console link `69e3aecb`, the var `VITEHUB_CONSOLE_KEY_CONSOLE_69E3AECB` in `nitro.config.ts`. Don't also set it as a Worker secret: a var and a secret with the same name make the deploy fail.
- Production uses Gmail push, and the five-minute poll stays on as a safety net. Pushes reach `/_vitehub/agents/labeller/webhooks/gmail` (`/api/_vitehub/...` before ViteHub `5178f7d`) from the subscription `email-labeller-gmail-push` in Google Cloud project `maxios-gog-mg-20260802` (ack deadline 600 s, retries 10 s to 600 s). A separate Access app with a bypass policy lets Pub/Sub through; the Channel verifies Google's OIDC token. The four `GMAIL_PUBSUB_*` settings must be build variables in Workers Builds, or the deploy turns push off.
- Gmail sends about 3,400 pushes a day, many caused by the labeller's own label changes. Before ViteHub's Gmail Channel fix (vite-hub/vitehub#4626), each one cost about 60 Durable Object requests, so push was off from 16 November 2026 until the fix shipped. A push now costs no requests when the cursor already covers it and about 6 when it finds nothing new. A push answers 503 when its sync fails or has work left, and Pub/Sub retries it. `wrangler tail email-labeller` shows each push's status.
