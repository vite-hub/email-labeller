import { defineConfig } from 'nitro'
import { loadEnv } from 'vite'

// Only nonsecret values below enter the generated Worker config.
const deployment = loadEnv('production', process.cwd(), '')
const variables = [
  'GOOGLE_CLIENT_ID', 'LABELLER_GATEWAY', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_AI_GATEWAY_ID',
  'GMAIL_PUBSUB_TOPIC', 'GMAIL_PUBSUB_SUBSCRIPTION', 'GMAIL_PUBSUB_AUDIENCE', 'GMAIL_PUBSUB_SERVICE_ACCOUNT',
  'LABELLER_DRY_RUN', 'LABELLER_TRASH_ENABLED', 'LABELLER_CLEANUP_ENABLED', 'LABELLER_MIN_CONFIDENCE', 'LABELLER_BODY_LIMIT',
]

export default defineConfig({
  compatibilityDate: '2026-10-01',
  serverDir: 'server',
  cloudflare: {
    wrangler: {
      ...deployment.CLOUDFLARE_ACCOUNT_ID && { account_id: deployment.CLOUDFLARE_ACCOUNT_ID },
      // Workers Logs keeps console output searchable in the dashboard and through the API. It keeps 10% of requests (Cloudflare
      // samples per request, so errors are sampled too; `wrangler tail` and the alerts webhook still see every failure). Invocation logs are off:
      // every Agent state call is its own Durable Object invocation, and those entries filled the Workers Logs quota.
      observability: { enabled: true, logs: { head_sampling_rate: 0.1, invocation_logs: false } },
      // ViteHub doesn't write Worker vars from Server Env yet, so the non-secret settings are listed here.
      vars: Object.fromEntries(variables.flatMap(name => deployment[name] ? [[name, deployment[name]]] : [])),
    },
  },
})
