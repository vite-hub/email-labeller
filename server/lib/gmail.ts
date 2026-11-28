import type { GmailClient } from 'vite-hub/channels/adapters'
import { useConnection } from 'vite-hub/connections/server'

const gmailApi = 'https://gmail.googleapis.com/gmail/v1/users/me/'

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
  const json: unknown = text ? JSON.parse(text) : {}
  if (!response.ok) {
    const reason = (json as { error?: { message?: string } }).error?.message ?? response.statusText
    throw Object.assign(new Error(`Gmail ${method} ${url.pathname}: ${response.status} ${reason}`), { status: response.status })
  }
  return json
}
