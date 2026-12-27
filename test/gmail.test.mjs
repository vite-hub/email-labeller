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
  let account
  setConnectionsRuntime({
    definitions: { google: googleConnection },
    store,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://oauth2.googleapis.com/token') {
        const claims = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', sub: account.id, email: account.email, email_verified: true })).toString('base64url')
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
  async function connect(id, email) {
    account = { id, email }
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
  await connect('1', 'fixture@example.com')
  return connect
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
  await setupGoogleConnection(t, () => new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: '1' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '1' })

  await setupGoogleConnection(t, () => new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: '2' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '2' })
})

test('a Google reconnect changes the cached mailbox without replacing the runtime', async (t) => {
  let emailAddress = 'fixture@example.com'
  const connect = await setupGoogleConnection(t, () => Response.json({ emailAddress, historyId: '1' }))
  const profile = () => gmailClient({ method: 'GET', path: 'profile' })
  assert.equal((await profile()).emailAddress, emailAddress)
  emailAddress = 'new@example.com'
  await getConnectionsRuntime().revoke({ actor: 'user:test', name: 'google' })
  await connect('2', emailAddress)
  assert.equal((await profile()).emailAddress, emailAddress)
})

test('incomplete profiles do not prevent an immediate retry', async (t) => {
  const valid = { emailAddress: 'fixture@example.com', historyId: '1' }
  const profiles = [{}, { ...valid, historyId: 1 }, valid]
  await setupGoogleConnection(t, () => Response.json(profiles.shift()))
  const profile = () => gmailClient({ method: 'GET', path: 'profile' })
  assert.deepEqual(await profile(), {})
  assert.deepEqual(await profile(), { ...valid, historyId: 1 })
  assert.deepEqual(await profile(), valid)
})

test('caches GET profile per runtime and returns independent copies on each hit', async (t) => {
  let profileFetches = 0
  let fieldsFetches = 0
  await setupGoogleConnection(t, (url) => {
    if (url.endsWith('/profile?fields=emailAddress')) {
      fieldsFetches += 1
      return new Response(JSON.stringify({ emailAddress: 'partial@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    profileFetches += 1
    return new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: String(profileFetches) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const first = await gmailClient({ method: 'GET', path: 'profile' })
  first.emailAddress = 'mutated@example.com'
  const second = await gmailClient({ method: 'GET', path: '/profile' })
  const partial = await gmailClient({ method: 'GET', path: 'profile', query: { fields: 'emailAddress' } })

  assert.equal(profileFetches, 1)
  assert.equal(fieldsFetches, 1)
  assert.deepEqual(second, { emailAddress: 'fixture@example.com', historyId: '1' })
  assert.deepEqual(partial, { emailAddress: 'partial@example.com' })
})

test('invalidates cached GET profile when GET history returns 404', async (t) => {
  t.mock.method(console, 'error', () => {})
  let profileFetches = 0
  await setupGoogleConnection(t, (url) => {
    if (url.endsWith('/profile')) {
      profileFetches += 1
      return new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: String(profileFetches * 100) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ error: { message: 'Requested entity was not found.' } }), {
      status: 404,
      statusText: 'Not Found',
      headers: { 'content-type': 'application/json' },
    })
  })

  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '100' })
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '100' })
  assert.equal(profileFetches, 1)

  await assert.rejects(
    gmailClient({ method: 'GET', path: 'history', query: { startHistoryId: '100' } }),
    { code: 'GMAIL_REQUEST_FAILED', status: 404 },
  )

  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '200' })
  assert.equal(profileFetches, 2)
})

test('invalidates cached GET profile on 401 and 403 responses', async (t) => {
  t.mock.method(console, 'error', () => {})
  for (const status of [401, 403]) {
    let profileFetches = 0
    await setupGoogleConnection(t, (url) => {
      if (url.endsWith('/profile')) {
        profileFetches += 1
        return new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: String(profileFetches) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ error: { message: 'Auth failed' } }), {
        status,
        statusText: status === 401 ? 'Unauthorized' : 'Forbidden',
        headers: { 'content-type': 'application/json' },
      })
    })

    assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '1' })
    assert.equal(profileFetches, 1)

    await assert.rejects(
      gmailClient({ method: 'GET', path: 'messages/m1' }),
      { code: 'GMAIL_REQUEST_FAILED', status },
    )

    assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '2' })
    assert.equal(profileFetches, 2)
  }
})

test('re-fetches GET profile after the 5-minute TTL expires', async (t) => {
  let now = 1_700_000_000_000
  t.mock.method(Date, 'now', () => now)
  let profileFetches = 0
  await setupGoogleConnection(t, () => {
    profileFetches += 1
    return new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: String(profileFetches) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '1' })
  now += 5 * 60_000 - 1
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '1' })
  assert.equal(profileFetches, 1)

  now += 1
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: '2' })
  assert.equal(profileFetches, 2)
})

test('coalesces concurrent in-flight GET profile and GET labels without caching sequential GET labels', async (t) => {
  let profileFetches = 0
  let labelFetches = 0
  await setupGoogleConnection(t, async (url) => {
    await new Promise(resolve => setTimeout(resolve, 15))
    if (url.endsWith('/profile')) {
      profileFetches += 1
      return new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: String(profileFetches) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    labelFetches += 1
    return new Response(JSON.stringify({ labels: [{ id: `Label_${labelFetches}`, name: 'Receipts' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const [p1, p2] = await Promise.all([
    gmailClient({ method: 'GET', path: 'profile' }),
    gmailClient({ method: 'GET', path: 'profile' }),
  ])
  assert.equal(profileFetches, 1)
  assert.deepEqual(p1, { emailAddress: 'fixture@example.com', historyId: '1' })
  assert.deepEqual(p2, { emailAddress: 'fixture@example.com', historyId: '1' })
  assert.notEqual(p1, p2)

  const [l1, l2] = await Promise.all([
    gmailClient({ method: 'GET', path: 'labels' }),
    gmailClient({ method: 'GET', path: 'labels' }),
  ])
  assert.equal(labelFetches, 1)
  assert.deepEqual(l1, { labels: [{ id: 'Label_1', name: 'Receipts' }] })
  assert.deepEqual(l2, { labels: [{ id: 'Label_1', name: 'Receipts' }] })
  assert.notEqual(l1, l2)

  // Sequential GET labels must not be served from cache.
  const l3 = await gmailClient({ method: 'GET', path: 'labels' })
  assert.equal(labelFetches, 2)
  assert.deepEqual(l3, { labels: [{ id: 'Label_2', name: 'Receipts' }] })
})

test('recovers cleanly after a rejected in-flight GET profile or GET labels request', async (t) => {
  t.mock.method(console, 'error', () => {})
  let profileAttempt = 0
  let labelAttempt = 0
  await setupGoogleConnection(t, async (url) => {
    await new Promise(resolve => setTimeout(resolve, 10))
    if (url.endsWith('/profile')) {
      profileAttempt += 1
      if (profileAttempt === 1) throw new TypeError('network down')
      return new Response(JSON.stringify({ emailAddress: 'fixture@example.com', historyId: 'recovered' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    labelAttempt += 1
    if (labelAttempt === 1) {
      return new Response('Upstream error', { status: 502, statusText: 'Bad Gateway' })
    }
    return new Response(JSON.stringify({ labels: [{ id: 'INBOX', name: 'INBOX' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const profileSettled = await Promise.allSettled([
    gmailClient({ method: 'GET', path: 'profile' }),
    gmailClient({ method: 'GET', path: 'profile' }),
  ])
  assert.equal(profileAttempt, 1)
  assert.equal(profileSettled[0].status, 'rejected')
  assert.equal(profileSettled[1].status, 'rejected')
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'profile' }), { emailAddress: 'fixture@example.com', historyId: 'recovered' })
  assert.equal(profileAttempt, 2)

  const labelSettled = await Promise.allSettled([
    gmailClient({ method: 'GET', path: 'labels' }),
    gmailClient({ method: 'GET', path: 'labels' }),
  ])
  assert.equal(labelAttempt, 1)
  assert.equal(labelSettled[0].status, 'rejected')
  assert.equal(labelSettled[1].status, 'rejected')
  assert.deepEqual(await gmailClient({ method: 'GET', path: 'labels' }), { labels: [{ id: 'INBOX', name: 'INBOX' }] })
  assert.equal(labelAttempt, 2)
})
