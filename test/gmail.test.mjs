import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createOwnedLibsqlClient } from '@vite-hub/agent/invocations'
import { drizzle } from 'drizzle-orm/libsql'
import { defineConnection } from 'vite-hub/connections'
import { google } from 'vite-hub/connections/google'
import { createDatabaseConnectionStore, getConnectionsRuntime, setConnectionsRuntime } from 'vite-hub/connections/server'
import { safeFailure } from '../server/lib/failures.ts'
import { gmailClient, recordTrashed } from '../server/lib/gmail.ts'

async function setupGoogleConnection(t, respond) {
  const directory = await mkdtemp(join(tmpdir(), 'labeller-gmail-'))
  const client = createOwnedLibsqlClient({ url: pathToFileURL(join(directory, 'connections.sqlite')).href })
  t.after(async () => {
    setConnectionsRuntime(undefined)
    client.close()
    await rm(directory, { recursive: true, force: true })
  })
  const store = createDatabaseConnectionStore({
    db: drizzle({ client }),
    encryptionKeys: [randomBytes(32)],
  })
  const googleConnection = defineConnection({
    provider: google({
      clientId: 'fixture-client.apps.googleusercontent.com',
      clientSecret: 'fixture-client-secret',
    }),
    scopes: ['https://www.googleapis.com/auth/gmail.modify'],
    access: { server: { read: true, write: ['fetch'] } },
  })
  setConnectionsRuntime({
    definitions: { google: googleConnection },
    store,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://oauth2.googleapis.com/token') {
        const claims = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', sub: '1', email: 'fixture@example.com', email_verified: true })).toString('base64url')
        return new Response(JSON.stringify({
          access_token: 'fixture-access-token',
          refresh_token: 'fixture-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'openid email https://www.googleapis.com/auth/gmail.modify',
          id_token: `e30.${claims}.c2ln`,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return respond(url, init)
    },
  })
  const runtime = getConnectionsRuntime()
  const { state } = await runtime.authorize({
    actor: 'user:test',
    name: 'google',
    redirectUri: 'http://127.0.0.1/_vitehub/connections/callback',
  })
  await runtime.complete({
    actor: 'user:test',
    code: 'fixture-code',
    state,
  })
}

test('non-JSON Gmail error responses fail with GMAIL_REQUEST_FAILED and HTTP status instead of SyntaxError', async (t) => {
  const logged = []
  t.mock.method(console, 'error', (...args) => { logged.push(args.join(' ')) })
  await setupGoogleConnection(t, () => new Response('<html><title>502 Bad Gateway</title></html>', {
    status: 502,
    statusText: 'Bad Gateway',
    headers: { 'content-type': 'text/html' },
  }))

  let caught
  try {
    await gmailClient({ method: 'GET', path: 'history' })
  }
  catch (error) {
    caught = error
  }
  assert.ok(caught instanceof Error, 'Expected gmailClient to reject on 502 HTML response')
  assert.equal(caught.code, 'GMAIL_REQUEST_FAILED')
  assert.equal(caught.status, 502)
  assert.deepEqual(safeFailure(caught), {
    message: 'GMAIL_REQUEST_FAILED (HTTP 502)',
    code: 'GMAIL_REQUEST_FAILED',
    status: 502,
  })
  assert.ok(logged.some(line => line.includes('502') && line.includes('Bad Gateway')), `Expected status log, got: ${JSON.stringify(logged)}`)
})

test('recordTrashed records confirmed trashed IDs and skips failed trash responses', async (t) => {
  t.mock.method(console, 'error', () => {})
  await setupGoogleConnection(t, (url) => {
    if (url.includes('msg%201/trash')) return new Response(JSON.stringify({ id: 'msg 1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable', headers: { 'content-type': 'text/plain' } })
  })

  const { trashed } = await recordTrashed(async () => {
    await gmailClient({ method: 'POST', path: '/messages/msg%201/trash' })
    await assert.rejects(
      gmailClient({ method: 'POST', path: '/messages/msg2/trash' }),
      { code: 'GMAIL_REQUEST_FAILED', status: 503 },
    )
  })
  assert.deepEqual([...trashed], ['msg 1'])
})

test('recordTrashed records the IDs of a batch that adds TRASH, and of no other or failed batch', async (t) => {
  t.mock.method(console, 'error', () => {})
  await setupGoogleConnection(t, (_url, init) => {
    if (String(init?.body).includes('missing')) return new Response('Not Found', { status: 404, statusText: 'Not Found' })
    return new Response(null, { status: 204 })
  })
  const batch = body => gmailClient({ method: 'POST', path: 'messages/batchModify', body })

  const { trashed } = await recordTrashed(async () => {
    await batch({ ids: ['m1', 'm2'], addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] })
    await batch({ ids: ['m3'], removeLabelIds: ['INBOX'] })
    await assert.rejects(batch({ ids: ['m4', 'missing'], addLabelIds: ['TRASH'] }), { code: 'GMAIL_REQUEST_FAILED', status: 404 })
  })
  assert.deepEqual([...trashed], ['m1', 'm2'])
})

test('overlapping recordTrashed runs keep their trashed IDs isolated', async (t) => {
  await setupGoogleConnection(t, async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  // Calls outside recordTrashed succeed without recording.
  await gmailClient({ method: 'GET', path: 'messages/m0' })
  await gmailClient({ method: 'POST', path: 'messages/m0/trash' })

  const [first, second] = await Promise.all([
    recordTrashed(async () => {
      await gmailClient({ method: 'GET', path: 'messages/a1' })
      await gmailClient({ method: 'POST', path: 'messages/a1/trash' })
      await gmailClient({ method: 'POST', path: 'messages/batchModify', body: { ids: ['a2'], addLabelIds: ['TRASH'] } })
    }),
    recordTrashed(async () => {
      await gmailClient({ method: 'POST', path: 'messages/b1/trash' })
      await gmailClient({ method: 'POST', path: 'messages/batchModify', body: { ids: ['b2'], addLabelIds: ['INBOX'] } })
    }),
  ])

  assert.deepEqual([...first.trashed], ['a1', 'a2'])
  assert.deepEqual([...second.trashed], ['b1'])
})

test('gmailClient picks up a replaced Connections runtime', async (t) => {
  await setupGoogleConnection(t, () => new Response(JSON.stringify({ source: 'first' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { source: 'first' })

  await setupGoogleConnection(t, () => new Response(JSON.stringify({ source: 'second' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { source: 'second' })
})
