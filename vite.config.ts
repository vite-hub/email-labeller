import { fileURLToPath } from 'node:url'
import { nitro } from 'nitro/vite'
import unimport from 'unimport/unplugin'
import { defineConfig, loadEnv } from 'vite'
import { vitehub } from 'vite-hub'
import { env } from 'vite-hub/env'
import type { OperationContributingPlugin } from 'vite-hub/operations'

/**
 * Where the labeller runs:
 * - `cloudflare` (the default): a Worker with KV, D1, Cron Triggers, Cloudflare Queues, and Durable Object state.
 * - `vercel`: Vercel Functions with Vercel Cron Jobs and Vercel Queues, and the Gmail Channel's state and the Database in
 *   one remote libSQL database, such as Turso.
 * - `node`: one Node process, as in the Docker image: KV, Agent state, the Queue, and the Database in files under
 *   `.data/`, and the Schedules on a timer inside the process.
 *
 * The Database holds the `google` Connection's encrypted grant and its activity, which Connections create on first use,
 * and the Webhooks deliveries table, which the migration in server/databases/default/migrations creates.
 */
const hosts = ['cloudflare', 'vercel', 'node'] as const
const isHost = (value: string): value is typeof hosts[number] => hosts.some(name => name === value)
const host = process.env.LABELLER_HOST || 'cloudflare'
if (!isHost(host)) throw new Error(`LABELLER_HOST must be ${hosts.join(', ')}, not "${host}"`)
// Cloudflare settings that the build reads: `.env` locally, build variables in Workers Builds.
const deployment = loadEnv('production', process.cwd(), '')

const hostOptions = {
  cloudflare: {
    // ViteHub serves the Worker on this custom domain instead of workers.dev.
    ...deployment.CLOUDFLARE_WORKER_DOMAIN && { publicUrl: `https://${deployment.CLOUDFLARE_WORKER_DOMAIN}` },
    // ViteHub writes the `KV` binding and the Agent state Durable Object.
    kv: { driver: 'cloudflare', namespaceId: deployment.CLOUDFLARE_KV_NAMESPACE_ID },
    // D1 as the `DB` binding.
    database: { driver: 'cloudflare', databaseName: 'email-labeller', databaseId: deployment.CLOUDFLARE_D1_DATABASE_ID },
    agent: true,
    // Webhooks sends each delivery through a Cloudflare Queue, `email-labeller-queue--<hex of vitehub-webhooks>`.
    queue: true,
  },
  vercel: {
    // A function's filesystem doesn't last, so the Gmail cursor and mailbox lock go to libSQL, such as Turso:
    // VITEHUB_AGENT_STATE_URL and VITEHUB_AGENT_STATE_AUTH_TOKEN, read when the function starts.
    agent: { providers: { state: { driver: 'libsql' } } },
    // The Database shares that libSQL database. Its tables don't overlap with the Agent state's.
    database: {
      connection: {
        url: env({ source: env.source('VITEHUB_AGENT_STATE_URL') }),
        authToken: env({ secret: true, source: env.source('VITEHUB_AGENT_STATE_AUTH_TOKEN') }),
      },
    },
    // Vercel Queues, through @vercel/queue.
    queue: true,
  },
  node: {
    trustProxy: true,
    // Node builds the request URL from the caller's Host, so the Console's signed calls, Connect among them, need the
    // app's origin at build time: LABELLER_PUBLIC_URL, such as https://labeller.example.com.
    ...process.env.LABELLER_PUBLIC_URL && { publicUrl: process.env.LABELLER_PUBLIC_URL },
    kv: { driver: 'fs-lite', base: '.data/kv' },
    // The Gmail Channel keeps its history cursor and mailbox lock in libSQL (VITEHUB_AGENT_STATE_URL).
    agent: { providers: { state: { driver: 'libsql', url: process.env.VITEHUB_AGENT_STATE_URL || 'file:.data/agent-state.db' } } },
    // A SQLite file on the `.data/` volume. The server applies pending migrations when it starts.
    database: { connection: { url: 'file:.data/database.db' }, migrateOnStart: true },
    // Queue jobs on the same volume, run inside the process.
    queue: { driver: 'local', base: '.data/queue' },
  },
} as const

// The admin actions in server/operations.ts, as Console actions, `vitehub labeller …` commands, and MCP tools.
const labellerOperations = {
  name: 'labeller-operations',
  vitehub: { operations: [{ module: fileURLToPath(new URL('./server/operations.ts', import.meta.url)), export: 'labellerOperations' }] },
} satisfies OperationContributingPlugin

// The routes in server/api/ use these without import lines. Other server files keep their imports: ViteHub bundles
// the Schedules, the Agent, the Connection, and what they load into Vercel functions itself, outside Vite, and the
// vitehub CLI loads server/operations.ts in Node. See AGENTS.md.
const serverFile = (path: string) => fileURLToPath(new URL(`./server/${path}`, import.meta.url))
const fromLib = (file: string, names: string[]) => names.map(name => ({ name, from: `#labeller-lib/${file}`, typeFrom: `./lib/${file}` }))
const routeImports = unimport.vite({
  include: ['server/api/**/*.ts'],
  // Committed, so `pnpm typecheck` works before a build. CI fails when a build changes it.
  dts: serverFile('auto-imports.d.ts'),
  imports: [
    ...['defineEventHandler', 'readValidatedBody'].map(name => ({ name, from: 'nitro/h3' })),
    ...['checkServiceToken', 'requireServiceToken'].map(name => ({ name, from: 'vite-hub/env' })),
    { name: 'gmailChannelStatus', from: 'vite-hub/channels/adapters' },
    ...fromLib('admin', ['backfill', 'labels', 'preview', 'sync']),
    ...fromLib('cleanup', ['cleanup']),
    ...fromLib('inputs', ['backfillInput', 'labelsInput', 'previewInput']),
  ],
})

export default defineConfig({
  resolve: { alias: { '#labeller-lib': serverFile('lib') } },
  plugins: [
    vitehub({
      host,
      env: {
        server: {
          // The `google` Connection's OAuth client (server/connections/google.ts). The Gmail Channel reads its push
          // settings, GMAIL_PUBSUB_*, from the environment itself.
          google: {
            clientId: env({ source: env.source('GOOGLE_CLIENT_ID') }),
            clientSecret: env({ secret: true, source: env.source('GOOGLE_CLIENT_SECRET') }),
          },
        },
      },
      comments: false,
      // Open the deployed app at console.vitehub.dev. The Console signs each call; the app keeps its public key in a
      // VITEHUB_CONSOLE_KEY_* variable. `vite dev` serves the Operations endpoint to this machine only.
      console: true,
      schedule: host === 'node' ? { runtime: { driver: 'process' } } : true,
      workflow: false,
      ...hostOptions[host],
    }),
    nitro({ replace: {
      __LABELLER_VERCEL__: JSON.stringify(host === 'vercel'),
      __LABELLER_CLOUDFLARE__: JSON.stringify(host === 'cloudflare'),
    } }),
    labellerOperations,
    routeImports,
  ],
})
