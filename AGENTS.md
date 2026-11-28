# Email labeller

Labels Maxi's Gmail on a Cloudflare Worker at https://email-labeller.onmax.me. The same app also builds for Vercel (`LABELLER_HOST=vercel`) and as a Docker image (`LABELLER_HOST=node`). It calls the Gmail API with Maxi's Google OAuth client and refresh token (`GMAIL_*`). Rules run first and Jev labels the rest, through the gateway in `LABELLER_GATEWAY` (production: `vercel`, `typesafe-ai/jev` on Vercel AI Gateway). Production runs live, with trash and cleanup enabled.

## Rules

- Jev decides labels. Never pick labels by hand. If Jev gets something wrong, improve the label descriptions in `labeller.config.ts`, deploy, and backfill the affected messages with `relabel: true`. `api preview` shows Jev's choice and probability for each message.
- Change Gmail through the Worker's admin endpoints, not directly. They apply the same rules and Jev as production.
- Gmail allows a limited number of API calls per minute, shared with the live Worker. Send work in batches and wait when you get a 403.

## Access

- `.env` (gitignored) has the production settings and `VITEHUB_SECRET`, the bearer token for `/api/*`.
- Executor (`tools.gmail.gmail.users.*`) gives agents direct Gmail access, but only for reads. The app itself doesn't use Executor.
- Cloudflare (Executor `tools.cloudflare`) manages Worker secrets. Secret values can't be read back. To rotate the token, set a new `VITEHUB_SECRET` on the Worker, then update `.env`.
- Cloudflare Workers Builds deploys every push to `main` with `pnpm build && pnpm typecheck`, then `pnpm run deploy`. It doesn't read `.env`: its settings are the build variables under Settings → Builds on the `email-labeller` Worker. When you add or rename a setting in `nitro.config.ts`, change it there too. `scripts/deploy.mjs` refuses a build without `GMAIL_CLIENT_ID`. The GitHub Actions deploy is skipped (`DEPLOY_ENABLED` is off).
- To deploy by hand, run `pnpm build && pnpm run deploy` after loading `.env`. `wrangler versions upload --config .output/server/wrangler.json` checks Worker startup without going live.
- After upgrading ViteHub, check Worker startup with `wrangler versions upload`. ViteHub keeps the Console journal in memory on Workers, and if that fallback regresses, startup fails because libsql rejects `file:` URLs.

## Common tasks

```sh
set -a; . ./.env; set +a
api() { curl -s -X POST "https://email-labeller.onmax.me/api/$1" -H "authorization: Bearer $VITEHUB_SECRET" -H 'content-type: application/json' -d "${2:-{\}}"; }

curl -s https://email-labeller.onmax.me/api/health -H "authorization: Bearer $VITEHUB_SECRET"  # 503 while sync fails; shows the error and skipped messages
api sync                                                       # repeat while it returns "more": true
api preview  '{"query":"in:inbox","max":10}'                 # read-only
api backfill '{"query":"in:inbox has:nouserlabels","max":100}' # repeat with pageToken
api backfill '{"ids":["..."],"relabel":true}'                  # let Jev redo labels
api cleanup                                                    # trash old labelled mail
```

See `README.md` for setup, rules syntax, and deployment.

## Console and push

- console.vitehub.dev signs its calls to `POST /_vitehub/rpc`. The Worker checks them with the public key of Console link `69e3aecb`, the var `VITEHUB_CONSOLE_KEY_CONSOLE_69E3AECB` in `nitro.config.ts`. Don't also set it as a Worker secret: a var and a secret with the same name make the deploy fail.
- Production uses Gmail push, and the five-minute poll stays on as a safety net. Pushes reach `/_vitehub/agents/labeller/webhooks/gmail` (`/api/_vitehub/...` before ViteHub `5178f7d`) from the subscription `email-labeller-gmail-push` in Google Cloud project `maxios-gog-mg-20260802` (ack deadline 600 s, retries 10 s to 600 s). A separate Access app with a bypass policy lets Pub/Sub through; the Channel verifies Google's OIDC token. The `GMAIL_PUBSUB_*` and `PUBSUB_*` settings must be build variables in Workers Builds, or the deploy turns push off.
- Gmail sends about 3,400 pushes a day, many caused by the labeller's own label changes. Before ViteHub's Gmail Channel fix (vite-hub/vitehub#4626), each one cost about 60 Durable Object requests, so push was off from 16 November 2026 until the fix shipped. A push now costs no requests when the cursor already covers it and about 6 when it finds nothing new. A push answers 503 when its sync fails or has work left, and Pub/Sub retries it. `wrangler tail email-labeller` shows each push's status.
