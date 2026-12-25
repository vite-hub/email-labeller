import { AsyncLocalStorage } from 'node:async_hooks'
import * as v from 'valibot'
import type { GmailClient } from 'vite-hub/channels/adapters'
import { useConnection } from 'vite-hub/connections/server'

const gmailApi = 'https://gmail.googleapis.com/gmail/v1/users/me/'
const gmailError = v.object({ error: v.object({ message: v.string() }) })
// The messages that Gmail moved to Trash in the current `recordTrashed()` run.
const trashedMessages = new AsyncLocalStorage<Set<string>>()
const trashBatch = v.object({ ids: v.array(v.string()), addLabelIds: v.pipe(v.array(v.string()), v.includes('TRASH')) })

/**
 * Sends the Gmail Channel's requests through the `google` Connection (server/connections/google.ts), which adds and
 * refreshes the access token. The Channel has no `connection` option yet, so this adapts its `client` seam.
 */
export const gmailClient: GmailClient = async ({ method, path, query, body }) => {
  const url = new URL(path.replace(/^\/+/, ''), gmailApi)
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(item))
  }
  // `fetch` hands back Gmail's own error responses as data, and reports Connection failures (no grant, refresh
  // rejected, write not allowed) as `error`.
  const [error, response] = await useConnection('google').fetch(url, {
    method,
    ...body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
  })
  if (error) throw error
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
  const resource = path.replace(/^\/+/, '')
  const trashed = /^messages\/([^/]+)\/trash$/.exec(resource)
  if (method === 'POST' && trashed) trashedMessages.getStore()?.add(decodeURIComponent(trashed[1]!))
  // Cleanup also moves a rule's matches with one `messages/batchModify` request. Gmail answers it with an empty body,
  // so its IDs count once Gmail answered 2xx. A batch that failed, such as the 404 that makes cleanup fall back to
  // one request per message, threw above and counts nothing.
  const batch = v.safeParse(trashBatch, body)
  if (method === 'POST' && resource === 'messages/batchModify' && batch.success) {
    for (const id of batch.output.ids) trashedMessages.getStore()?.add(id)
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
