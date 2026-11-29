import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { defineAgent, runAgent } from 'vite-hub/agent'
import { createLibsqlAgentInvocationStore } from '@vite-hub/agent/invocations'
import { installAgentInvocations } from '@vite-hub/agent/invocations/app'
import { labellerInvocations } from '../server/lib/invocations.ts'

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
})
