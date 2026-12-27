import { AsyncLocalStorage } from 'node:async_hooks'
import * as v from 'valibot'
import type { GmailClient } from 'vite-hub/channels/adapters'
import { getConnectionsRuntime, useConnection } from 'vite-hub/connections/server'

const gmailApi = 'https://gmail.googleapis.com/gmail/v1/users/me/'
const historyPath = '/gmail/v1/users/me/history'
const labelsPath = '/gmail/v1/users/me/labels'
const profileUrl = new URL('profile', gmailApi).href
const labelsUrl = new URL('labels', gmailApi).href
const profileCacheTtlMs = 5 * 60_000
const gmailError = v.object({ error: v.object({ message: v.string() }) })
// The messages that Gmail moved to Trash in the current `recordTrashed()` run.
const trashedMessages = new AsyncLocalStorage<Set<string>>()
const trashPath = /^messages\/([^/]+)\/trash$/
const trashBatch = v.object({ ids: v.array(v.string()), addLabelIds: v.pipe(v.array(v.string()), v.includes('TRASH')) })

interface BufferedResponse {
  status: number
  statusText: string
  headers: Array<[string, string]>
  body: string
}

type CoalescedResult = { error: unknown } | { response: BufferedResponse }

const createGoogleFetch = () => useConnection('google').fetch
let cachedRuntime: ReturnType<typeof getConnectionsRuntime> | undefined
let cachedFetch: ReturnType<typeof createGoogleFetch> | undefined
let profileCache: { fetchedAt: number, response: BufferedResponse } | undefined
let cachedGrant: string | undefined
let profileGeneration = 0
const inFlight = new Map<string, Promise<CoalescedResult>>()

function invalidateProfileCache() {
  profileCache = undefined
  profileGeneration += 1
  inFlight.delete(profileUrl)
}

function resolveConnection() {
  const runtime = getConnectionsRuntime()
  if (cachedRuntime !== runtime) {
    cachedRuntime = runtime
    cachedFetch = createGoogleFetch()
    profileCache = undefined
    profileGeneration += 1
    inFlight.clear()
  }
  return { runtime, fetch: cachedFetch! }
}

function toResponse({ status, statusText, headers, body }: BufferedResponse): Response {
  const nullBody = status === 204 || status === 205 || status === 304
  return new Response(nullBody ? null : body, { status, statusText, headers })
}

async function bufferResponse(response: Response): Promise<BufferedResponse> {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers.entries()),
    body: await response.text(),
  }
}

const gmailProfile = v.object({ emailAddress: v.string(), historyId: v.string() })

function isProfile(text: string): boolean {
  if (!text) return false
  try {
    return v.is(gmailProfile, JSON.parse(text))
  }
  catch {
    return false
  }
}

function unwrapCoalesced(result: CoalescedResult): Response {
  if ('error' in result) throw result.error
  return toResponse(result.response)
}

async function fetchGmail(url: URL, method: string, body?: unknown): Promise<Response> {
  const { runtime, fetch } = resolveConnection()
  const init = {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  }
  const isProfileGet = method === 'GET' && url.href === profileUrl
  const isLabelsGet = method === 'GET' && url.href === labelsUrl

  if (isProfileGet || isLabelsGet) {
    // A revoke and reconnect can replace the mailbox without replacing the runtime.
    const connection = await runtime.inspect('google').catch((error: unknown) => {
      if (cachedRuntime === runtime) invalidateProfileCache()
      throw error
    })
    if (cachedRuntime !== runtime) return fetchGmail(url, method, body)
    const grant = connection.status === 'connected' && connection.account?.id && connection.connectedAt
      ? JSON.stringify([connection.account.id, connection.connectedAt])
      : undefined
    if (!grant || grant !== cachedGrant) {
      cachedGrant = grant
      invalidateProfileCache()
      inFlight.clear()
    }
    if (!grant) {
      const [error, response] = await fetch(url, init)
      if (error) throw error
      return response
    }
    if (isProfileGet && profileCache && Date.now() - profileCache.fetchedAt < profileCacheTtlMs) {
      return toResponse(profileCache.response)
    }

    const key = url.href
    const pending = inFlight.get(key)
    if (pending) return unwrapCoalesced(await pending)

    const startGen = profileGeneration
    const promise = (async (): Promise<CoalescedResult> => {
      const [error, response] = await fetch(url, init)
      if (error) {
        if (cachedRuntime === runtime) invalidateProfileCache()
        return { error }
      }
      const buffered = await bufferResponse(response)
      if (response.status === 401 || response.status === 403) {
        if (cachedRuntime === runtime) invalidateProfileCache()
      }
      else if (isProfileGet && response.ok && isProfile(buffered.body) && cachedRuntime === runtime && startGen === profileGeneration) {
        profileCache = { fetchedAt: Date.now(), response: buffered }
      }
      return { response: buffered }
    })()
    inFlight.set(key, promise)
    try {
      return unwrapCoalesced(await promise)
    }
    finally {
      if (inFlight.get(key) === promise) inFlight.delete(key)
    }
  }

  const isLabelsMutation = method !== 'GET' && (url.pathname === labelsPath || url.pathname.startsWith(`${labelsPath}/`))
  if (isLabelsMutation) inFlight.delete(labelsUrl)

  const [error, response] = await fetch(url, init)
  if (isLabelsMutation && cachedRuntime === runtime) inFlight.delete(labelsUrl)
  if (error) {
    if (cachedRuntime === runtime) invalidateProfileCache()
    throw error
  }
  if (
    response.status === 401
    || response.status === 403
    || (method === 'GET' && url.pathname === historyPath && response.status === 404)
  ) {
    if (cachedRuntime === runtime) invalidateProfileCache()
  }
  return response
}

/**
 * Sends the Gmail Channel's requests through the `google` Connection (server/connections/google.ts), which adds and
 * refreshes the access token. The Channel has no `connection` option yet, so this adapts its `client` seam.
 */
export const gmailClient: GmailClient = async ({ method, path, query, body }) => {
  const resource = path.replace(/^\/+/, '')
  const url = new URL(resource, gmailApi)
  if (query) {
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined) continue
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(item))
    }
  }
  // `fetch` hands back Gmail's own error responses as data, and reports Connection failures (no grant, refresh
  // rejected, write not allowed) as `error`.
  const response = await fetchGmail(url, method, body)
  const text = await response.text()
  let json: unknown = {}
  if (text) {
    try {
      json = JSON.parse(text)
    }
    catch (parseError) {
      if (response.ok) throw parseError
    }
  }
  if (!response.ok) {
    // Gmail's reason can quote the request, so only the log gets it. The error reaches health, the journal, and alerts.
    const parsed = v.safeParse(gmailError, json)
    const reason = parsed.success ? parsed.output.error.message : response.statusText
    console.error(`[gmail] ${method} ${url.pathname}: ${response.status} ${reason}`)
    throw Object.assign(new Error(`Gmail ${method} ${url.pathname} answered ${response.status}`), { code: 'GMAIL_REQUEST_FAILED', status: response.status })
  }
  const store = trashedMessages.getStore()
  if (store && method === 'POST') {
    const trashed = trashPath.exec(resource)
    if (trashed) {
      store.add(decodeURIComponent(trashed[1]!))
    }
    else if (resource === 'messages/batchModify') {
      // Cleanup also moves a rule's matches with one `messages/batchModify` request. Gmail answers it with an empty body,
      // so its IDs count once Gmail answered 2xx. A batch that failed, such as the 404 that makes cleanup fall back to
      // one request per message, threw above and counts nothing.
      const batch = v.safeParse(trashBatch, body)
      if (batch.success) {
        for (const id of batch.output.ids) store.add(id)
      }
    }
  }
  return json
}

/**
 * Runs `run` and returns, with its result, the IDs of the messages that Gmail confirmed it moved to Trash during the run:
 * those of a `trash` request or of a `batchModify` request that Gmail answered with 2xx.
 * Each run keeps its own IDs, also while runs overlap.
 */
export async function recordTrashed<T>(run: () => Promise<T>): Promise<{ result: T, trashed: ReadonlySet<string> }> {
  const trashed = new Set<string>()
  const result = await trashedMessages.run(trashed, run)
  return { result, trashed }
}
