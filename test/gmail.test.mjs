import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createOwnedLibsqlClient } from '@vite-hub/agent/invocations'
import { createChannelWebhookRouteHandler, installChannelsConsoleHost, markDiscoveredAgentName, setAgentHostCapabilities } from '@vite-hub/agent/server/internal'
import { drizzle } from 'drizzle-orm/libsql'
import { defineAgent } from 'vite-hub/agent'
import { gmailClient, syncGmailChannel } from 'vite-hub/agent/channels'
import { gmail } from 'vite-hub/channels/adapters'
import { defineConnection } from 'vite-hub/connections'
import { google } from 'vite-hub/connections/google'
import { createConnectionsRuntime, createDatabaseConnectionStore } from 'vite-hub/connections/server'
import googleConnection from '../server/connections/google.ts'
import { safeFailure } from '../server/lib/failures.ts'

async function setupGoogleConnection(t, respond) {
  const directory = await mkdtemp(join(tmpdir(), 'labeller-gmail-'))
  const client = createOwnedLibsqlClient({ url: pathToFileURL(join(directory, 'connections.sqlite')).href })
  t.after(async () => {
    setAgentHostCapabilities(undefined)
    client.close()
    await rm(directory, { recursive: true, force: true })
  })
  const store = createDatabaseConnectionStore({
    db: drizzle({ client }),
    encryptionKeys: [randomBytes(32)],
  })
  const connection = defineConnection({
    provider: google({
      clientId: 'fixture-client.apps.googleusercontent.com',
      clientSecret: 'fixture-client-secret',
    }),
    scopes: googleConnection.scopes,
    access: googleConnection.access,
  })
  const runtime = createConnectionsRuntime({
    definitions: { google: connection },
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
  const { state } = await runtime.authorize({
    actor: 'user:test',
    name: 'google',
    redirectUri: 'http://127.0.0.1/_vitehub/connections/callback',
  })
  await runtime.complete({ actor: 'user:test', code: 'fixture-code', state })

  const capabilities = { connections: { runtime: () => runtime } }
  setAgentHostCapabilities(capabilities)
  const agent = defineAgent({
    channels: { gmail: gmail({ connection: 'google' }) },
    driver: { run: () => ({ text: 'ok' }) },
  })
  markDiscoveredAgentName(agent, 'labeller')
  installChannelsConsoleHost({
    agents: { labeller: agent },
    handlers: { labeller: createChannelWebhookRouteHandler(agent) },
    options: () => ({ capabilities }),
  })
  return { agent, runtime }
}

test('google connection grants agent:labeller unapproved fetch writes and keeps server access', () => {
  assert.deepEqual(googleConnection.access, {
    'agent:labeller': { read: true, write: ['fetch'], approve: false },
    server: { read: true, write: ['fetch'] },
  })
})

test('non-JSON Gmail error responses through native connection fail with CHANNEL_GMAIL_REQUEST_FAILED and HTTP status', async (t) => {
  const { agent } = await setupGoogleConnection(t, () => new Response('<html><title>502 Bad Gateway</title></html>', {
    status: 502,
    statusText: 'Bad Gateway',
    headers: { 'content-type': 'text/html' },
  }))

  const client = await gmailClient(agent.channels.gmail)
  let caught
  try {
    await client({ method: 'GET', path: 'history' })
  }
  catch (error) {
    caught = error
  }
  assert.ok(caught instanceof Error, 'Expected Gmail connection client to reject on 502 HTML response')
  assert.equal(caught.code, 'CHANNEL_GMAIL_REQUEST_FAILED')
  assert.equal(caught.status, 502)
  assert.deepEqual(safeFailure(caught), {
    message: 'CHANNEL_GMAIL_REQUEST_FAILED (HTTP 502)',
    code: 'CHANNEL_GMAIL_REQUEST_FAILED',
    status: 502,
  })
})

test('native Gmail connection client batches label sync writes via POST /batch/gmail/v1', async (t) => {
  const urls = []
  const { agent } = await setupGoogleConnection(t, (url, init) => {
    urls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`)
    if (url.endsWith('/profile')) {
      return Response.json({ emailAddress: 'fixture@example.com', historyId: '1' })
    }
    if (url.endsWith('/labels')) {
      return Response.json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] })
    }
    if (url.endsWith('/batch/gmail/v1')) {
      const boundary = 'resp_boundary'
      const body = [
        `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-item-0>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"id":"Label_1","name":"Orders","type":"user"}\r\n`,
        `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-item-1>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"id":"Label_2","name":"Work","type":"user"}\r\n`,
        `--${boundary}--\r\n`,
      ].join('')
      return new Response(body, { status: 200, headers: { 'content-type': `multipart/mixed; boundary=${boundary}` } })
    }
    return new Response('Not Found', { status: 404 })
  })

  const client = await gmailClient(agent.channels.gmail)
  const synced = await syncGmailChannel(gmail({
    labels: { Orders: { description: 'Orders' }, Work: { description: 'Work' } },
    client,
  }), { apply: true })
  assert.equal(synced.applied, true)
  assert.ok(urls.includes('POST /batch/gmail/v1'), `Expected multipart batch call, got: ${JSON.stringify(urls)}`)
})
