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

const batchObservationUpdatesSymbol = Symbol.for('vitehub.agentInvocationBatchObservationUpdates')
const atomicTerminalReleaseSymbol = Symbol.for('vitehub.agentInvocationAtomicTerminalRelease')
const instanceLocalSymbol = Symbol.for('vitehub.agentInvocationsInstanceLocal')

type InvocationRecord = NonNullable<Awaited<ReturnType<AgentInvocationStore['get']>>>
type InvocationSummary = NonNullable<Awaited<ReturnType<AgentInvocationStore['getSummary']>>>
type InvocationGetOptions = Parameters<AgentInvocationStore['get']>[1]
type InvocationStep = { key: string, value: string }

export type LabellerInvocationStore = AgentInvocationStore & {
  deleteUser?: (userId: string) => Promise<readonly string[]> | readonly string[]
  getMany?: (ids: readonly string[], options?: InvocationGetOptions) => Promise<readonly InvocationRecord[]> | readonly InvocationRecord[]
  getSteps?: (id: string) => Promise<InvocationStep[]> | InvocationStep[]
  getSummaries?: (ids: readonly string[]) => Promise<readonly InvocationSummary[]> | readonly InvocationSummary[]
  putStep?: (id: string, claimId: string, step: InvocationStep) => Promise<boolean> | boolean
}

export function createLazyJournalStore(select: () => Promise<LabellerInvocationStore>): LabellerInvocationStore {
  let resolved: LabellerInvocationStore | undefined
  let pending: Promise<LabellerInvocationStore> | undefined
  const load = () => pending ??= select().then((loaded) => {
    resolved = loaded
    return loaded
  }, (error) => {
    pending = undefined
    throw error
  })
  const forward = <T>(run: (target: LabellerInvocationStore) => T | Promise<T>): T | Promise<T> => (
    resolved ? run(resolved) : load().then(run)
  )
  const store: LabellerInvocationStore = {
    open: () => forward(async (target) => { await target.open?.() }),
    claim: (...args) => forward(target => target.claim(...args)),
    create: (...args) => forward(target => target.create(...args)),
    delete: (...args) => forward((target) => {
      if (!target.delete) throw new Error('This Agent Invocation store does not support delete.')
      return target.delete(...args)
    }),
    deleteUser: userId => forward((target) => {
      if (!target.deleteUser) throw new Error('This Agent Invocation store does not support deleteUser.')
      return target.deleteUser(userId)
    }),
    get: (...args) => forward(target => target.get(...args)),
    getMany: (ids, options) => ids.length === 0
      ? []
      : forward(async (target) => {
          if (target.getMany) return await target.getMany(ids, options)
          return (await Promise.all(ids.map(id => target.get(id, options)))).filter(record => record !== undefined)
        }),
    getClaimToken: (...args) => forward(target => target.getClaimToken(...args)),
    getSteps: id => forward(target => target.getSteps ? target.getSteps(id) : []),
    getSummary: (...args) => forward(target => target.getSummary(...args)),
    getSummaries: ids => ids.length === 0
      ? []
      : forward(async (target) => {
          if (target.getSummaries) return await target.getSummaries(ids)
          return (await Promise.all(ids.map(id => target.getSummary(id)))).filter(summary => summary !== undefined)
        }),
    list: (...args) => forward(target => target.list(...args)),
    listAgentNames: () => forward(target => target.listAgentNames!()),
    listCapabilityIds: (...args) => forward(target => target.listCapabilityIds!(...args)),
    listTriggeredBy: (...args) => forward(target => target.listTriggeredBy!(...args)),
    prune: (...args) => forward((target) => {
      if (!target.prune) throw new Error('This Agent Invocation store does not support prune.')
      return target.prune(...args)
    }),
    putStep: (id, claimId, step) => forward(target => target.putStep ? target.putStep(id, claimId, step) : false),
    release: (...args) => forward(target => target.release(...args)),
    update: (...args) => forward(target => target.update(...args)),
  }
  Object.defineProperties(store, {
    [batchObservationUpdatesSymbol]: {
      get: () => Boolean(resolved && Reflect.get(resolved, batchObservationUpdatesSymbol) === true),
    },
    [atomicTerminalReleaseSymbol]: {
      get: () => Boolean(resolved && Reflect.get(resolved, atomicTerminalReleaseSymbol) === true),
    },
    [instanceLocalSymbol]: {
      get: () => (resolved
        ? Reflect.get(resolved, instanceLocalSymbol)
        : load().then(target => Reflect.get(target, instanceLocalSymbol))),
    },
  })
  return store
}

function journalStore(): LabellerInvocationStore {
  return createLazyJournalStore(selectStore)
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
