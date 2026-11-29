import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { createLibsqlAgentInvocationStore, createOwnedLibsqlClient } from '@vite-hub/agent/invocations'

// Runs against a Node build, started as the Docker image starts it. Signed calls on Node need the build's public URL:
// `LABELLER_HOST=node LABELLER_PUBLIC_URL=http://labeller.test pnpm build`, then `pnpm test:node`.
const output = resolve(process.env.LABELLER_TEST_OUTPUT || '.output/server')
const publicUrl = process.env.LABELLER_PUBLIC_URL || 'http://labeller.test'
const consoleKey = generateKeyPairSync('ed25519').privateKey
const seeded = 'inv_before_upgrade'
let directory, app, base, logs = ''

/** Calls an Operation on `POST /_vitehub/rpc`, signed as the Console signs it. */
async function rpc(name, input) {
  const url = new URL('/_vitehub/rpc', publicUrl)
  const body = JSON.stringify({ t: 'q', i: 'test', m: name, a: [input] })
  const time = String(Math.floor(Date.now() / 1000))
  const digest = createHash('sha256').update(body).digest('base64url')
  const caller = Buffer.from(JSON.stringify({ via: 'cli' })).toString('base64url')
  const text = ['vitehub-signature-v1', 'POST', url.pathname, url.origin, time, 'TEST', digest, caller].join('\n')
  const signature = sign(null, Buffer.from(text), consoleKey).toString('base64url')
  const response = await fetch(new URL(url.pathname, base), { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-vitehub-caller': caller,
    'x-vitehub-signature': `key=TEST, t=${time}, origin=${url.origin}, body=${digest}, v1=${signature}` } })
  const reply = await response.json()
  assert.equal(reply.e, undefined, `${name}: ${JSON.stringify(reply.e)}\n${logs}`)
  return reply.r
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'labeller-journal-'))
  const journal = `file:${join(directory, 'agent-invocations.sqlite')}`
  // An Invocation that an earlier version wrote to the journal the Dockerfile names.
  const client = createOwnedLibsqlClient({ url: journal })
  const time = new Date().toISOString()
  await createLibsqlAgentInvocationStore({ client, maxAge: false, maxRecords: false }).create({ id: seeded, agentName: 'labeller',
    status: 'completed', createdAt: time, updatedAt: time, completedAt: time, observations: [], traceId: '1'.repeat(32) })
  client.close()

  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  base = `http://127.0.0.1:${port}`
  app = spawn(process.execPath, [resolve(output, 'index.mjs')], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
    HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'production',
    VITEHUB_AGENT_STATE_URL: `file:${join(directory, 'agent-state.db')}`, VITEHUB_AGENT_INVOCATIONS_DATABASE_URL: journal,
    VITEHUB_CONSOLE_KEY_TEST: consoleKey.export({ format: 'jwk' }).x } })
  for (const stream of [app.stdout, app.stderr]) stream.on('data', chunk => { logs += chunk })
  const deadline = Date.now() + 30_000
  while (true) {
    if (app.exitCode !== null) throw new Error(logs)
    const ready = await new Promise(resolve => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('error', () => resolve(false))
    })
    if (ready) break
    if (Date.now() > deadline) throw new Error(logs)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
})

after(async () => {
  if (app && app.exitCode === null) { app.kill('SIGTERM'); await once(app, 'exit') }
  if (directory) await rm(directory, { recursive: true, force: true })
})

test('the Console lists the Invocations already in VITEHUB_AGENT_INVOCATIONS_DATABASE_URL', async () => {
  const { invocations } = await rpc('invocations.list', { agent: 'labeller' })
  assert.ok(invocations.some(({ id }) => id === seeded), `${JSON.stringify(invocations)}\n${logs}`)
})
