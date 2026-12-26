// doctor-disable-next-line vitehub/no-internal-imports -- ViteHub has no public path for defaultAgentInvocationsDatabase yet; the journal store needs it to pick libSQL or the app Database.
import { defaultAgentInvocationsDatabase } from '@vite-hub/agent/internal/default-invocations-core'
import { resolveDefaultAgentInvocations } from '@vite-hub/agent/invocations/app'
import { usageNode } from '@vite-hub/agent/usage'
import { defineAgentInvocations, type AgentInvocationStore } from 'vite-hub/agent/server'
import { safeFailure } from './failures.ts'

declare const __LABELLER_VERCEL__: boolean
declare const __LABELLER_CLOUDFLARE__: boolean

function tokenUsage(value: unknown) {
  const totals = usageNode(value, false)
  if (!totals) return
  const { inputTokens, outputTokens, totalTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens } = totals
  return { usage: {
    inputTokens, outputTokens, totalTokens,
    inputTokenDetails: { cacheReadTokens: cachedInputTokens, cacheWriteTokens },
    outputTokenDetails: { reasoningTokens },
  } }
}

export function labellerInvocations() {
  return defineAgentInvocations({
    content: 'metadata',
    configuration: 'metadata',
    redactError: safeFailure,
    redact: ({ attributes, ...observation }) => {
      const metadata = Object.fromEntries(Object.entries(attributes ?? {}).filter(([key, value]) => (
        key === 'result.status' && (value === 'completed' || value === 'failed' || value === 'cancelled')
        || key.startsWith('usage.') && typeof value === 'number' && Number.isFinite(value)
      )))
      const usage = observation.name === 'agent.invocation.finish' && tokenUsage(attributes?.['usage.record'])
      if (usage) metadata['usage.record'] = usage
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

async function databaseStore() {
  const { createDatabaseAgentInvocationStore } = await import('vite-hub/agent/invocations/database')
  return createDatabaseAgentInvocationStore()
}

async function selectStore() {
  // On Cloudflare the default journal is the `DB` D1 binding, which is the app Database. Returning before the libSQL
  // import keeps the libSQL client out of the Worker.
  const cloudflare = typeof __LABELLER_CLOUDFLARE__ !== 'undefined' && __LABELLER_CLOUDFLARE__
  if (cloudflare) return databaseStore()
  const vercel = typeof __LABELLER_VERCEL__ !== 'undefined' && __LABELLER_VERCEL__
  if (vercel && !process.env.VITEHUB_AGENT_INVOCATIONS_DATABASE_URL?.trim()) return databaseStore()

  const journal = resolveDefaultAgentInvocations()
  const database = journal && defaultAgentInvocationsDatabase(journal)
  if (database?.driver === 'libsql') {
    const { createLibsqlAgentInvocationStore } = await import('vite-hub/agent/invocations')
    return createLibsqlAgentInvocationStore({ client: await database.open(), maxAge: false, maxRecords: false })
  }
  return databaseStore()
}
