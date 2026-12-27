import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const configPath = '.output/server/wrangler.json'
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const namespace = config.kv_namespaces?.find(namespace => namespace.binding === 'KV')
if (!config.account_id || !namespace?.id || namespace.id === '00000000000000000000000000000000') {
  throw new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_KV_NAMESPACE_ID, then rebuild before deploying')
}
// nitro.config.ts drops empty vars, and the Worker fails every request without these.
const missing = ['GOOGLE_CLIENT_ID'].filter(name => !config.vars?.[name])
if (missing.length) throw new Error(`Set ${missing.join(', ')}, then rebuild before deploying`)
// ViteHub leaves the `DB` binding out while CLOUDFLARE_D1_DATABASE_ID is empty, and the `google` Connection keeps its
// grant there.
if (!config.d1_databases?.some(database => database.binding === 'DB' && database.database_id)) {
  throw new Error('Set CLOUDFLARE_D1_DATABASE_ID, then rebuild before deploying')
}

function wrangler(args, options = {}) {
  const result = spawnSync('pnpm', ['exec', 'wrangler', ...args], { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  return result
}

// Webhooks sends each delivery through a Cloudflare Queue, and `wrangler deploy` fails on a producer whose Queue
// doesn't exist.
for (const { queue } of config.queues?.producers ?? []) {
  const info = wrangler(['queues', 'info', queue, '--config', configPath], { stdio: 'pipe', encoding: 'utf8' })
  if (info.status === 0) continue
  const output = `${info.stdout}${info.stderr}`
  // Wrangler's words when its lookup by name finds no Queue. Any other failure, such as auth, is Wrangler's to report.
  if (output.includes(`Queue "${queue}" does not exist.`)) {
    throw new Error(`The Cloudflare Queue ${queue} does not exist. Create it with \`pnpm exec wrangler queues create ${queue}\` or \`pnpm vitehub provision run --host cloudflare\`, then deploy again`)
  }
  process.stderr.write(output)
  throw new Error(`\`wrangler queues info ${queue}\` failed with exit code ${info.status}, so the deploy stopped before it checked that the Queue exists. Wrangler's output is above`)
}
// One labelled message takes about 100 database and state calls in sequence, and Cloudflare runs a Worker near the caller,
// which can be an ocean away from D1. Regions with one clear counterpart pin directly; others (such as D1's `APAC`, which
// spans all of Asia) fall back to Cloudflare Smart Placement.
const placementRegions = {
  ENAM: 'aws:us-east-1',
  WNAM: 'aws:us-west-2',
  WEUR: 'aws:eu-central-1',
  EEUR: 'gcp:europe-central2',
  OC: 'aws:ap-southeast-2',
}
if (!config.placement) {
  const { database_name: name } = config.d1_databases.find(database => database.binding === 'DB')
  const info = wrangler(['d1', 'info', name, '--json', '--config', configPath], { stdio: 'pipe', encoding: 'utf8' })
  const d1Region = /"running_in_region":\s*"(\w+)"/.exec(info.stdout)?.[1]
  const region = placementRegions[d1Region]
  if (region) {
    writeFileSync(configPath, JSON.stringify({ ...config, placement: { region } }, null, 2))
    console.log(`The Worker runs in ${region}, next to its D1 database (${d1Region}).`)
  }
  else {
    process.stderr.write(info.stderr)
    writeFileSync(configPath, JSON.stringify({ ...config, placement: { mode: 'smart' } }, null, 2))
    console.warn(`No fixed Worker region for D1 region ${d1Region ?? 'that Wrangler could not read'}, so Smart Placement is enabled.`)
  }
}

// The Webhooks deliveries table, from server/databases/default/migrations. Applied migrations are skipped.
const migrate = wrangler(['d1', 'migrations', 'apply', 'DB', '--remote', '--config', configPath])
if (migrate.status !== 0) {
  process.exitCode = migrate.status ?? 1
}
else {
  process.exitCode = wrangler(['deploy', '--config', configPath]).status ?? 1
}
