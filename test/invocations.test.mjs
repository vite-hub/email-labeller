import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { defineAgent, runAgent } from 'vite-hub/agent'
import { defineAgentInvocations } from 'vite-hub/agent/server'
import { createDatabaseAgentInvocationStore } from 'vite-hub/agent/invocations/database'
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

function makeMockStore({ batchCapable = true, instanceLocal = false, withExtensions = true } = {}) {
  const calls = { open: 0, get: 0, getMany: 0, getSummary: 0, getSummaries: 0, getSteps: 0, putStep: 0, deleteUser: 0 }
  const timestamp = new Date().toISOString()
  const record = id => ({ id, agentName: 'labeller', status: 'completed', traceId: id, createdAt: timestamp, updatedAt: timestamp, observations: [] })
  const summary = id => ({ id, agentName: 'labeller', status: 'completed', createdAt: timestamp, updatedAt: timestamp })
  const store = {
    async open() { calls.open++ },
    async claim() { return true },
    async create(input) { return { created: true, record: { ...input, observations: [] } } },
    async delete() { return 'deleted' },
    async get(id) { calls.get++; return id === 'missing' ? undefined : record(id) },
    async getClaimToken() { return undefined },
    async getSummary(id) { calls.getSummary++; return id === 'missing' ? undefined : summary(id) },
    async list() { return { invocations: [] } },
    async listAgentNames() { return ['labeller'] },
    async listCapabilityIds() { return [] },
    async listTriggeredBy() { return [] },
    async prune() { return { dryRun: false, ids: [] } },
    async release() {},
    async update(id) { return record(id) },
    ...(withExtensions
      ? {
          async deleteUser(userId) { calls.deleteUser++; return [`del_${userId}`] },
          async getMany(ids) { calls.getMany++; return ids.filter(id => id !== 'missing').map(record) },
          async getSteps(id) { calls.getSteps++; return [{ key: `step_${id}`, value: 'ok' }] },
          async getSummaries(ids) { calls.getSummaries++; return ids.filter(id => id !== 'missing').map(summary) },
          async putStep() { calls.putStep++; return true },
        }
      : {}),
  }
  if (batchCapable) {
    Object.defineProperty(store, Symbol.for('vitehub.agentInvocationBatchObservationUpdates'), { get: () => true })
    Object.defineProperty(store, Symbol.for('vitehub.agentInvocationAtomicTerminalRelease'), { get: () => true })
  }
  if (instanceLocal) {
    Object.defineProperty(store, Symbol.for('vitehub.agentInvocationsInstanceLocal'), { get: () => true })
  }
  return { store, calls }
}

test('createLazyJournalStore forwards capability symbols and batch/extension methods', async () => {
  const batchSymbol = Symbol.for('vitehub.agentInvocationBatchObservationUpdates')
  const atomicReleaseSymbol = Symbol.for('vitehub.agentInvocationAtomicTerminalRelease')
  const instanceLocalSymbol = Symbol.for('vitehub.agentInvocationsInstanceLocal')

  const { store: inner, calls } = makeMockStore({ batchCapable: true, instanceLocal: true, withExtensions: true })
  let selectCalls = 0
  const lazy = createLazyJournalStore(async () => {
    selectCalls++
    return inner
  })

  // Before loading, capability checks stay false without triggering select().
  assert.equal(Reflect.get(lazy, batchSymbol), false)
  assert.equal(Reflect.get(lazy, atomicReleaseSymbol), false)
  assert.equal(selectCalls, 0)

  // Empty batch requests short-circuit without loading the store.
  assert.deepEqual(await lazy.getSummaries([]), [])
  assert.deepEqual(await lazy.getMany([]), [])
  assert.equal(selectCalls, 0)

  // Once opened, symbols and batch/extension methods forward directly to the underlying store.
  await lazy.open()
  assert.equal(selectCalls, 1)
  assert.equal(calls.open, 1)
  assert.equal(Reflect.get(lazy, batchSymbol), true)
  assert.equal(Reflect.get(lazy, atomicReleaseSymbol), true)
  assert.equal(await Reflect.get(lazy, instanceLocalSymbol), true)

  const summaries = await lazy.getSummaries(['a', 'b', 'c'])
  assert.deepEqual(summaries.map(s => s.id), ['a', 'b', 'c'])
  assert.equal(calls.getSummaries, 1)
  assert.equal(calls.getSummary, 0)

  const records = await lazy.getMany(['a', 'b'])
  assert.deepEqual(records.map(r => r.id), ['a', 'b'])
  assert.equal(calls.getMany, 1)
  assert.equal(calls.get, 0)

  assert.equal(await lazy.putStep('a', 'claim_1', { key: 'k', value: 'v' }), true)
  assert.deepEqual(await lazy.getSteps('a'), [{ key: 'step_a', value: 'ok' }])
  assert.deepEqual(await lazy.deleteUser('user_1'), ['del_user_1'])
  assert.equal(calls.putStep, 1)
  assert.equal(calls.getSteps, 1)
  assert.equal(calls.deleteUser, 1)
})

test('createLazyJournalStore falls back cleanly when the loaded store lacks optional methods or symbols', async () => {
  const batchSymbol = Symbol.for('vitehub.agentInvocationBatchObservationUpdates')
  const atomicReleaseSymbol = Symbol.for('vitehub.agentInvocationAtomicTerminalRelease')
  const instanceLocalSymbol = Symbol.for('vitehub.agentInvocationsInstanceLocal')

  const { store: inner, calls } = makeMockStore({ batchCapable: false, instanceLocal: false, withExtensions: false })
  const lazy = createLazyJournalStore(async () => inner)

  await lazy.open()
  assert.equal(Reflect.get(lazy, batchSymbol), false)
  assert.equal(Reflect.get(lazy, atomicReleaseSymbol), false)
  assert.equal(await Reflect.get(lazy, instanceLocalSymbol), undefined)

  const summaries = await lazy.getSummaries(['a', 'missing', 'b'])
  assert.deepEqual(summaries.map(s => s.id), ['a', 'b'])
  assert.equal(calls.getSummary, 3)

  const records = await lazy.getMany(['a', 'missing'])
  assert.deepEqual(records.map(r => r.id), ['a'])
  assert.equal(calls.get, 2)

  assert.deepEqual(await lazy.getSteps('a'), [])
  assert.equal(await lazy.putStep('a', 'claim_1', { key: 'k', value: 'v' }), false)
  await assert.rejects(Promise.resolve().then(() => lazy.deleteUser('user_1')), /deleteUser/)
})

test('createLazyJournalStore retries after a failed lazy load and shares in-flight loads', async () => {
  const batchSymbol = Symbol.for('vitehub.agentInvocationBatchObservationUpdates')
  const { store: inner } = makeMockStore({ batchCapable: true })
  let attempts = 0
  const lazy = createLazyJournalStore(async () => {
    attempts++
    if (attempts === 1) throw new Error('transient open failure')
    return inner
  })

  await assert.rejects(Promise.all([lazy.getSummary('a'), lazy.getSummary('b')]), /transient open failure/)
  assert.equal(attempts, 1)
  assert.equal(Reflect.get(lazy, batchSymbol), false)

  const summary = await lazy.getSummary('a')
  assert.equal(summary?.id, 'a')
  assert.equal(attempts, 2)
  assert.equal(Reflect.get(lazy, batchSymbol), true)

  // Subsequent calls reuse the resolved store without re-invoking select().
  await lazy.getSummary('b')
  assert.equal(attempts, 2)
})

test('the agent batches observations and releases the claim in the terminal update', async (t) => {
  const batch = Symbol.for('vitehub.agentInvocationBatchObservationUpdates')
  const atomic = Symbol.for('vitehub.agentInvocationAtomicTerminalRelease')
  const database = createDatabaseAgentInvocationStore()
  assert.ok(batch in database && atomic in database)
  assert.equal(typeof database.getMany, 'function')
  assert.equal(typeof database.getSummaries, 'function')

  const directory = await mkdtemp(join(tmpdir(), 'labeller-counts-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  async function measure(enabled) {
    const url = pathToFileURL(join(directory, `${enabled}.sqlite`)).href
    const inner = createLibsqlAgentInvocationStore({ url })
    const lazy = createLazyJournalStore(async () => inner)
    const calls = { update: 0, release: 0 }
    const store = new Proxy(lazy, {
      get(target, key) {
        if (!enabled && (key === batch || key === atomic)) return false
        if (key === 'update' || key === 'release') {
          return (...args) => {
            calls[key]++
            return target[key](...args)
          }
        }
        return target[key]
      },
    })
    const agent = defineAgent({
      name: 'labeller', runtime: false, invocations: defineAgentInvocations({ store }),
      driver: { run: () => ({ text: 'done' }) },
    })
    const [error] = await runAgent(agent, { prompt: 'test' })
    assert.ifError(error)
    return calls
  }
  const baseline = await measure(false)
  const batched = await measure(true)
  assert.ok(batched.update < baseline.update)
  assert.equal(baseline.release, 1)
  assert.equal(batched.release, 0)
})
