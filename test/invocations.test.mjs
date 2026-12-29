import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { defineAgent, runAgent } from 'vite-hub/agent'
import { createLibsqlAgentInvocationStore } from '@vite-hub/agent/invocations'
import { installAgentInvocations } from '@vite-hub/agent/invocations/app'
import { invocationUsage } from '@vite-hub/agent/usage'
import { createLazyJournalStore, labellerInvocations } from '../server/lib/invocations.ts'

test('the configured SQLite journal keeps existing history and redacts new records', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'labeller-invocations-'))
  t.after(async () => rm(directory, { recursive: true, force: true }))
  const url = pathToFileURL(join(directory, 'agent-invocations.sqlite')).href
  t.mock.method(process, 'cwd', () => directory)
  const previousUrl = process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL
  process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL = url
  t.after(() => {
    installAgentInvocations({ default: false })
    if (previousUrl === undefined) delete process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL
    else process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL = previousUrl
  })

  const timestamp = new Date().toISOString()
  const previousStore = createLibsqlAgentInvocationStore({ url })
  await previousStore.create({
    id: 'before-upgrade', agentName: 'labeller', status: 'completed', traceId: 'before-upgrade',
    createdAt: timestamp, completedAt: timestamp, updatedAt: timestamp, observations: [],
  })
  installAgentInvocations({ journal: {
    projectRoot: directory,
    libsql: () => import('@vite-hub/agent/internal/default-invocations-libsql'),
  } })

  const journal = labellerInvocations()
  assert.equal((await journal.get('before-upgrade'))?.status, 'completed')
  const mail = 'Synthetic private email text for the journal fixture'
  const agent = defineAgent({
    name: 'labeller', runtime: false, invocations: journal,
    driver: { run() { throw Object.assign(new Error(`Provider echoed: ${mail}`), { status: 400 }) } },
  })
  const [error] = await runAgent(agent, { prompt: mail })
  assert.ok(error)

  const records = (await journal.list({ status: 'failed' })).invocations
  assert.equal(records.length, 1)
  const record = await previousStore.get(records[0].id)
  assert.equal(record?.status, 'failed')
  assert.deepEqual(record.error, { message: 'Error (HTTP 400)', status: 400 })
  assert.ok(record.observations.length > 0)
  assert.equal(JSON.stringify(record).includes(mail), false)

  const successfulAgent = defineAgent({
    name: 'labeller', runtime: false, invocations: journal,
    driver: { run: () => ({ text: mail, usage: {
      inputTokens: 11, outputTokens: 7, totalTokens: 18,
      inputTokenDetails: { cacheReadTokens: 2 }, outputTokenDetails: { reasoningTokens: 3 },
      raw: { providerPayload: mail },
    } }) },
  })
  const [usageError] = await runAgent(successfulAgent, { prompt: mail })
  assert.ifError(usageError)
  const [completed] = (await journal.list({ status: 'completed' })).invocations.filter(record => record.id !== 'before-upgrade')
  const stored = await previousStore.get(completed.id)
  assert.deepEqual(invocationUsage(stored), {
    inputTokens: 11, outputTokens: 7, totalTokens: 18, cachedInputTokens: 2, reasoningTokens: 3,
  })
  assert.equal(JSON.stringify(stored).includes(mail), false)
  assert.equal(JSON.stringify(stored).includes('providerPayload'), false)
})

test('a Vercel build without VERCEL uses the app Database unless a journal URL is configured', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'labeller-vercel-journal-'))
  t.after(async () => rm(directory, { recursive: true, force: true }))
  globalThis.__LABELLER_VERCEL__ = true
  t.after(() => { delete globalThis.__LABELLER_VERCEL__ })
  const keys = ['VERCEL', 'VITEHUB_AGENT_INVOCATIONS_DATABASE_URL']
  const saved = keys.map(key => process.env[key])
  keys.forEach(key => { delete process.env[key] })
  t.after(() => {
    installAgentInvocations({ default: false })
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    })
  })
  const journal = {
    projectRoot: directory,
    libsql: () => import('@vite-hub/agent/internal/default-invocations-libsql'),
  }
  installAgentInvocations({ journal })

  await assert.rejects(labellerInvocations().get('missing'), { code: 'DATABASE_NOT_FOUND' })

  const url = pathToFileURL(join(directory, 'explicit.sqlite')).href
  process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL = url
  installAgentInvocations({ journal })
  const timestamp = new Date().toISOString()
  await createLibsqlAgentInvocationStore({ url }).create({
    id: 'explicit', agentName: 'labeller', status: 'completed', traceId: 'explicit',
    createdAt: timestamp, completedAt: timestamp, updatedAt: timestamp, observations: [],
  })
  assert.equal((await labellerInvocations().get('explicit'))?.id, 'explicit')
})

test('labellerInvocations forwards createAndClaim, batch reads, and store capability symbols', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'labeller-invocations-caps-'))
  t.after(async () => rm(directory, { recursive: true, force: true }))
  const url = pathToFileURL(join(directory, 'caps.sqlite')).href
  const previousUrl = process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL
  process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL = url
  t.after(() => {
    installAgentInvocations({ default: false })
    if (previousUrl === undefined) delete process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL
    else process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL = previousUrl
  })
  installAgentInvocations({ journal: {
    projectRoot: directory,
    libsql: () => import('@vite-hub/agent/internal/default-invocations-libsql'),
  } })

  const store = createLazyJournalStore()
  assert.equal(typeof store.createAndClaim, 'function')
  assert.equal(typeof store.getMany, 'function')
  assert.equal(typeof store.getSummaries, 'function')
  assert.equal(Reflect.get(store, Symbol.for('vitehub.agentInvocationCreateAndClaim')), true)

  const now = new Date().toISOString()
  const created = await store.createAndClaim({
    id: 'cap-1', agentName: 'labeller', status: 'running', traceId: 'cap-1',
    createdAt: now, updatedAt: now, observations: [],
  }, 'claim-1', 30_000)
  assert.equal(created.claimed, true)
  assert.equal(Reflect.get(store, Symbol.for('vitehub.agentInvocationBatchObservationUpdates')), true)
  assert.equal(Reflect.get(store, Symbol.for('vitehub.agentInvocationAtomicTerminalRelease')), true)
  assert.deepEqual((await store.getMany(['cap-1', 'missing'])).map(record => record.id), ['cap-1'])
  assert.deepEqual((await store.getSummaries(['cap-1', 'missing'])).map(record => record.id), ['cap-1'])
})
