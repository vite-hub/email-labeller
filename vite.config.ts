import { nitro } from 'nitro/vite'
import { defineConfig, loadEnv } from 'vite'
import { vitehub } from 'vite-hub'
import { env } from 'vite-hub/env'

/**
 * Where the labeller runs:
 * - `cloudflare` (the default): a Worker with KV, Cron Triggers, and Durable Object state.
 * - `vercel`: Vercel Functions with Vercel Cron Jobs, and the Gmail Channel's state in a remote libSQL database
 *   (VITEHUB_AGENT_STATE_URL).
 * - `node`: one Node process, as in the Docker image: KV and Agent state in files under `.data/`, and the Schedules on a
 *   timer inside the process.
 */
const hosts = ['cloudflare', 'vercel', 'node'] as const
const host = process.env.LABELLER_HOST || 'cloudflare'
if (!hosts.includes(host as never)) throw new Error(`LABELLER_HOST must be ${hosts.join(', ')}, not "${host}"`)
// Cloudflare settings that the build reads: `.env` locally, build variables in Workers Builds.
const deployment = loadEnv('production', process.cwd(), '')

const hostOptions = {
  cloudflare: {
    // ViteHub serves the Worker on this custom domain instead of workers.dev.
    ...deployment.CLOUDFLARE_WORKER_DOMAIN && { publicUrl: `https://${deployment.CLOUDFLARE_WORKER_DOMAIN}` },
    // ViteHub writes the `KV` binding and the Agent state Durable Object.
    kv: { driver: 'cloudflare', namespaceId: deployment.CLOUDFLARE_KV_NAMESPACE_ID },
    agent: true,
  },
  vercel: {
    // A function's filesystem doesn't last, so the Gmail cursor and mailbox lock go to libSQL, such as Turso:
    // VITEHUB_AGENT_STATE_URL and VITEHUB_AGENT_STATE_AUTH_TOKEN, read when the function starts.
    agent: { providers: { state: { driver: 'libsql' } } },
  },
  node: {
    trustProxy: true,
    kv: { driver: 'fs-lite', base: '.data/kv' },
    // The Gmail Channel keeps its history cursor and mailbox lock in libSQL (VITEHUB_AGENT_STATE_URL).
    agent: { providers: { state: { driver: 'libsql', url: process.env.VITEHUB_AGENT_STATE_URL || 'file:.data/agent-state.db' } } },
  },
} as const

export default defineConfig({
  plugins: [
    vitehub({
      host: host as typeof hosts[number],
      env: {
        server: {
          // The Gmail Channel calls the Gmail API with a Google OAuth client and a refresh token for your mailbox.
          gmail: {
            clientId: env({ source: env.source('GMAIL_CLIENT_ID') }),
            clientSecret: env({ secret: true, source: env.source('GMAIL_CLIENT_SECRET') }),
            refreshToken: env({ secret: true, source: env.source('GMAIL_REFRESH_TOKEN') }),
            pubsubTopic: env({ optional: true, source: env.source('GMAIL_PUBSUB_TOPIC') }),
            pubsubAudience: env({ optional: true, source: env.source('PUBSUB_AUDIENCE') }),
            pubsubServiceAccount: env({ optional: true, source: env.source('PUBSUB_SERVICE_ACCOUNT') }),
            pubsubSubscription: env({ optional: true, source: env.source('GMAIL_PUBSUB_SUBSCRIPTION') }),
          },
        },
      },
      comments: false,
      database: false,
      // Open the deployed app at console.vitehub.dev. The Console signs each call; the app keeps its public key in a
      // VITEHUB_CONSOLE_KEY_* variable. `vite dev` serves the Operations endpoint to this machine only.
      console: true,
      schedule: host === 'node' ? { runtime: { driver: 'process' } } : true,
      workflow: false,
      ...hostOptions[host as typeof hosts[number]],
    }),
    nitro() as never,
  ],
})
