import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/deploy.mjs', import.meta.url))

/** Runs scripts/deploy.mjs with a fake `pnpm` that logs each call and answers `d1 info`. */
function deploy({ info, config = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'labeller-deploy-'))
  try {
    mkdirSync(join(root, '.output/server'), { recursive: true })
    const configPath = join(root, '.output/server/wrangler.json')
    writeFileSync(configPath, JSON.stringify({
      account_id: 'account',
      vars: { GOOGLE_CLIENT_ID: 'client' },
      kv_namespaces: [{ binding: 'KV', id: 'kv' }],
      d1_databases: [{ binding: 'DB', database_name: 'email-labeller', database_id: 'd1' }],
      ...config,
    }))
    writeFileSync(join(root, 'pnpm'), `#!${process.execPath}
const args = process.argv.slice(4)
require('node:fs').appendFileSync('calls.log', args.slice(0, 2).join(' ') + '\\n')
if (args[1] === 'info') {
  const { stdout = '', stderr = '', status = 0 } = ${JSON.stringify(info)}
  process.stdout.write(stdout)
  process.stderr.write(stderr)
  process.exitCode = status
}
`)
    chmodSync(join(root, 'pnpm'), 0o755)
    const { status, stderr } = spawnSync(process.execPath, [script], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` },
    })
    const calls = readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n')
    return { status, stderr, calls, config: JSON.parse(readFileSync(configPath, 'utf8')) }
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const region = name => ({ stdout: JSON.stringify({ name: 'email-labeller', running_in_region: name }, null, 2) })

test('places the Worker next to its D1 database', () => {
  const result = deploy({ info: region('ENAM') })
  assert.equal(result.status, 0)
  assert.deepEqual(result.config.placement, { region: 'aws:us-east-1' })
  assert.equal(result.config.vars.GOOGLE_CLIENT_ID, 'client')
  assert.deepEqual(result.calls, ['d1 info', 'd1 migrations', 'deploy --config'])
})

test('keeps a placement from nitro.config.ts', () => {
  const result = deploy({ info: region('ENAM'), config: { placement: { mode: 'smart' } } })
  assert.deepEqual(result.config.placement, { mode: 'smart' })
  assert.deepEqual(result.calls, ['d1 migrations', 'deploy --config'])
})

test('deploys without a placement when the region is unknown or unreadable', () => {
  for (const info of [region('APAC'), { status: 1, stderr: 'timed out' }]) {
    const result = deploy({ info })
    assert.equal(result.status, 0)
    assert.equal(result.config.placement, undefined)
    assert.match(result.stderr, /No Worker placement/)
    assert.equal(result.calls.at(-1), 'deploy --config')
  }
})
