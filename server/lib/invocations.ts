import { defaultAgentInvocationsDatabase } from '@vite-hub/agent/internal/default-invocations-core'
import { resolveDefaultAgentInvocations } from '@vite-hub/agent/invocations/app'
import { createDatabaseAgentInvocationStore } from '@vite-hub/agent/invocations/database'
import { defineAgentInvocations, type AgentInvocationStore } from 'vite-hub/agent/server'
import { safeFailure } from './failures.ts'

export function labellerInvocations() {
  return defineAgentInvocations({
    content: 'metadata',
    configuration: 'metadata',
    redactError: safeFailure,
    redact: ({ attributes, ...observation }) => {
      const metadata = Object.fromEntries(Object.entries(attributes ?? {}).filter(([key, value]) => (
        key === 'result.status' && (value === 'completed' || value === 'failed' || value === 'cancelled')
        || key.startsWith('usage.') && typeof value === 'number'
      )))
      return { ...observation, attributes: metadata }
    },
    store: journalStore(),
  })
}

function journalStore(): AgentInvocationStore {
  let pending: Promise<AgentInvocationStore> | undefined
  const load = () => pending ??= selectStore().catch((error) => {
    pending = undefined
    throw error
  })
  return {
    open: async () => { await (await load()).open?.() },
    claim: async (...args) => (await load()).claim(...args),
    create: async (...args) => (await load()).create(...args),
    delete: async (...args) => (await load()).delete!(...args),
    get: async (...args) => (await load()).get(...args),
    getClaimToken: async (...args) => (await load()).getClaimToken(...args),
    getSummary: async (...args) => (await load()).getSummary(...args),
    list: async (...args) => (await load()).list(...args),
    listAgentNames: async () => (await load()).listAgentNames!(),
    listCapabilityIds: async (...args) => (await load()).listCapabilityIds!(...args),
    listTriggeredBy: async (...args) => (await load()).listTriggeredBy!(...args),
    prune: async (...args) => (await load()).prune!(...args),
    release: async (...args) => (await load()).release(...args),
    update: async (...args) => (await load()).update(...args),
  }
}

async function selectStore() {
  const journal = resolveDefaultAgentInvocations()
  const database = journal && defaultAgentInvocationsDatabase(journal)
  if (database?.driver === 'libsql' && (!process.env.VERCEL || process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL?.trim())) {
    const { createLibsqlAgentInvocationStore } = await import('@vite-hub/agent/invocations')
    return createLibsqlAgentInvocationStore({ client: await database.open(), maxAge: false, maxRecords: false })
  }
  return createDatabaseAgentInvocationStore()
}
