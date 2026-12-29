import { defineAgent } from 'vite-hub/agent'
import { replayChannel } from 'vite-hub/agent/server'
import { getConnectionsRuntime } from 'vite-hub/connections/server'
import labeller from '../agents/labeller'
import { settings } from './settings'

function createReplayAgent(relabel: boolean) {
  return defineAgent({
    name: 'labeller',
    extends: labeller,
    // Admin previews and backfills do not persist private mail or classification results.
    invocations: false,
    options: { relabel },
  })
}

type ReplayAgent = ReturnType<typeof createReplayAgent>
let replayAgent: ReplayAgent | undefined
let relabelAgent: ReplayAgent | undefined

function getReplayAgent(relabel: boolean) {
  if (relabel) return relabelAgent ??= createReplayAgent(true)
  return replayAgent ??= createReplayAgent(false)
}

function createReplayRuntime() {
  const memoValues = new Map<string, unknown>()
  const pending: Promise<unknown>[] = []
  return {
    runtime: {
      capabilities: { connections: { runtime: getConnectionsRuntime } },
      memo<T>(key: string, create: () => T): T {
        if (!memoValues.has(key)) memoValues.set(key, create())
        // SAFETY: Each memo key is populated exclusively by its own `create: () => T` factory within this single replay run.
        return memoValues.get(key) as T
      },
      runtime: 'unknown' as const,
      waitUntil(promise: Promise<unknown>) {
        pending.push(Promise.resolve(promise).catch(() => {}))
      },
    },
    async flush() {
      await Promise.allSettled(pending)
    },
  }
}

export async function replay(options: { query: string, max: number, pageToken?: string, ids?: string[], preview?: boolean, relabel?: boolean }) {
  const agent = getReplayAgent(options.relabel === true)
  const { runtime, flush } = createReplayRuntime()
  try {
    const result = await replayChannel(agent, 'gmail', {
      dryRun: options.preview === true || settings.LABELLER_DRY_RUN,
      force: true,
      limit: options.max,
      cursor: options.pageToken,
      query: options.ids ? { ids: options.ids } : { query: options.query },
      runtime,
    })
    const decisions = result.items.flatMap(item => item.status === 'completed' ? [{ messageId: item.key, result: item.output }] : [])
    return { ...result, decisions }
  }
  finally {
    await flush()
  }
}
