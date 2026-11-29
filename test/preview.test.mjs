import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'

const token = 'fixture-admin-token-with-32-characters'
const oauth = { clientId: 'fixture-client.apps.googleusercontent.com', clientSecret: 'fixture-client-secret', code: 'fixture-authorization-code' }
const accessToken = 'fixture-access-token'
// The test signs Console calls like console.vitehub.dev does, with its own key pair: `VITEHUB_CONSOLE_KEY_TEST` on the app.
const consoleKey = generateKeyPairSync('ed25519').privateKey
const consolePublicKey = consoleKey.export({ format: 'jwk' }).x
const typesafeKey = 'fixture-typesafe-key'
const calls = []
const writes = []
const tokenRequests = []
const jevRequests = []
// Webhook deliveries the fixture received: raw body and headers, in order.
const hooks = []
// The receivers' copies of LABELLER_WEBHOOK_SECRET and LABELLER_ALERTS_WEBHOOK_SECRET.
const secrets = { mail: 'fixture-mail-webhook-secret', alerts: 'fixture-alerts-webhook-secret' }
// While true, Gmail answers 500 to the history the poll Schedule reads.
let historyFails = false
let historyIncludesJev = false
let cleanupSucceeds = false
const privateExcerpt = 'Fixture email: private dinner plans'
const labels = [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS', type: 'system' }]
const fixtures = [
  ['bot', 'notifications@github.com', 'Re: issue', { 'X-GitHub-Sender': 'renovate[bot]' }],
  ['github', 'notifications@github.com', 'New issue', {}],
  ['published', 'support@npmjs.com', 'Successfully published package', {}],
  ['staged', 'support@npmjs.com', 'Successfully staged package', {}],
  ['promotions', 'offers@example.com', 'Offer', {}],
]
const toMessage = ([id, from, subject, headers], text = 'Fixture email') => ({
  id, threadId: id, internalDate: '1793900000000', labelIds: id === 'promotions' ? ['INBOX', 'CATEGORY_PROMOTIONS'] : ['INBOX'],
  snippet: text, payload: { mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') },
    headers: Object.entries({ From: from, Subject: subject, ...headers }).map(([name, value]) => ({ name, value })) },
})
const messages = fixtures.map(fixture => toMessage(fixture))
// No rule matches this one, so Jev sees it on an ID backfill or when history includes it.
const unmatched = toMessage(['jev', 'friend@example.com', 'Dinner on Friday?', {}], privateExcerpt)

/** Gmail REST API, `users/me/<path>`: one handler per method and resource. */
function gmail(method, path, body, query) {
  const [resource, id, action] = path.split('/').map(decodeURIComponent)
  const message = id && [...messages, unmatched].find(candidate => candidate.id === id)
  const route = `${method} ${resource}${id ? '/:id' : ''}${action ? `/${action}` : ''}`
  calls.push(route)
  switch (route) {
    case 'GET profile': return { emailAddress: 'fixture@example.com', historyId: historyIncludesJev ? '3' : '1' }
    case 'GET history':
      if (historyFails) throw new Error(privateExcerpt)
      return historyIncludesJev
        ? { historyId: '3', history: [{ messagesAdded: [{ message: { id: 'jev' } }] }] }
        : { historyId: '2', history: [] }
    case 'GET labels': return { labels }
    case 'GET labels/:id': return labels.find(label => label.id === id)
    case 'POST labels': {
      const label = { id: `Label_${labels.length}`, name: body.name, type: 'user' }
      labels.push(label)
      return label
    }
    case 'GET messages': {
      if (query?.startsWith('label:"Promotions" older_than:')) return { messages: [{ id: 'promotions' }, { id: 'missing' }] }
      if (query?.startsWith('label:"Security" older_than:')) return { messages: [{ id: 'missing' }] }
      return { messages: messages.map(({ id }) => ({ id })) }
    }
    case 'GET messages/:id': return message
    case 'POST messages/:id/modify':
      writes.push(['modify', id, body.addLabelIds?.map(labelId => labels.find(label => label.id === labelId)?.name)])
      return message
    case 'POST messages/:id/trash':
      writes.push(['trash', id])
      return message
  }
  throw new Error(`Unexpected Gmail request: ${route}`)
}

let worker, server, directory, entry, base, authorization, logs = ''

/** Calls an Operation on `POST /_vitehub/rpc`, signed as https://vitehub.dev/docs/console/signed-requests describes. */
async function rpc(name, input, { signed = true } = {}) {
  const url = new URL('/_vitehub/rpc', base)
  const body = JSON.stringify({ t: 'q', i: 'test', m: name, a: [input] })
  const headers = { 'content-type': 'application/json' }
  if (signed) {
    const time = String(Math.floor(Date.now() / 1000))
    const digest = createHash('sha256').update(body).digest('base64url')
    const caller = Buffer.from(JSON.stringify({ via: 'cli' })).toString('base64url')
    const text = ['vitehub-signature-v1', 'POST', url.pathname, url.origin, time, 'TEST', digest, caller].join('\n')
    const signature = sign(null, Buffer.from(text), consoleKey).toString('base64url')
    Object.assign(headers, { 'x-vitehub-caller': caller,
      'x-vitehub-signature': `key=TEST, t=${time}, origin=${url.origin}, body=${digest}, v1=${signature}` })
  }
  const response = await fetch(url, { method: 'POST', headers, body })
  if (!signed) return response
  const reply = await response.json()
  assert.equal(reply.e, undefined, `${name}: ${JSON.stringify(reply.e)}\n${logs}`)
  return reply.r
}

before(async () => {
  // Stands in for Google OAuth, the Gmail API, and TypeSafe. The test entry below sends the Worker's requests here.
  server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const url = new URL(request.url, 'http://fixture')
    const reply = (status, value) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    try {
      if (url.pathname.startsWith('/hooks/')) {
        hooks.push({ webhook: url.pathname.slice('/hooks/'.length), headers: request.headers, body })
        return reply(200, {})
      }
      if (url.pathname === '/oauth/token') {
        tokenRequests.push(Object.fromEntries(new URLSearchParams(body)))
        // Google's answer to a code exchange: tokens, and an ID token that names the account.
        const claims = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', sub: '1', email: 'fixture@example.com', email_verified: true })).toString('base64url')
        return reply(200, { access_token: accessToken, refresh_token: 'fixture-refresh-token', expires_in: 3600, token_type: 'Bearer',
          scope: 'openid email https://www.googleapis.com/auth/gmail.modify', id_token: `e30.${claims}.c2ln` })
      }
      if (url.pathname.startsWith('/typesafe/')) {
        jevRequests.push({ path: url.pathname.slice('/typesafe'.length), authorization: request.headers.authorization })
        return reply(400, { error: { message: privateExcerpt } })
      }
      const prefix = '/gmail/gmail/v1/users/me/'
      if (!url.pathname.startsWith(prefix)) return reply(404, { error: { message: `Unknown fixture path ${url.pathname}` } })
      if (request.headers.authorization !== `Bearer ${accessToken}`) return reply(401, { error: { message: 'Missing access token' } })
      const path = url.pathname.slice(prefix.length)
      if (request.method === 'POST' && (path === 'messages/missing/trash' || (path === 'messages/promotions/trash' && !cleanupSucceeds))) {
        calls.push('POST messages/:id/trash')
        return reply(404, { error: { message: 'Message no longer exists' } })
      }
      reply(200, gmail(request.method, path, body ? JSON.parse(body) : undefined, url.searchParams.get('q')))
    } catch (error) { reply(500, { error: { message: String(error) } }) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const fixture = `http://127.0.0.1:${server.address().port}`

  directory = await mkdtemp(resolve('.wrangler/preview-test-'))
  const output = resolve(process.env.LABELLER_TEST_OUTPUT || '.output/server')
  const config = JSON.parse(await readFile(resolve(output, 'wrangler.json'), 'utf8'))
  // The Worker calls Google's and TypeSafe's fixed URLs. This entry, next to the built one so Wrangler finds its modules,
  // sends those requests to the fixture server and leaves the rest alone.
  entry = resolve(output, `preview-test-${process.pid}.mjs`)
  const main = `./${config.main.replace(/^\.\//, '')}`
  await writeFile(entry, `import worker from ${JSON.stringify(main)}
export * from ${JSON.stringify(main)}
const fixture = ${JSON.stringify(fixture)}
const hosts = { 'oauth2.googleapis.com': '/oauth', 'gmail.googleapis.com': '/gmail', 'api.typesafe.ai': '/typesafe' }
const upstream = globalThis.fetch
globalThis.fetch = (input, init) => {
  const request = new Request(input, init)
  const url = new URL(request.url)
  const prefix = hosts[url.hostname]
  return upstream(prefix === undefined ? request : new Request(fixture + prefix + url.pathname + url.search, request))
}
export default worker
`)
  config.main = entry
  if (config.assets) config.assets.directory = resolve(output, config.assets.directory)
  delete config.routes
  delete config.account_id
  config.vars = { GOOGLE_CLIENT_ID: oauth.clientId, VITEHUB_CONSOLE_KEY_TEST: consolePublicKey,
    LABELLER_DRY_RUN: 'false', LABELLER_TRASH_ENABLED: 'true', LABELLER_CLEANUP_ENABLED: 'true' }
  // A build without CLOUDFLARE_D1_DATABASE_ID has no `DB` binding. Local D1 takes any ID.
  if (!config.d1_databases?.some(database => database.binding === 'DB')) {
    config.d1_databases = [...config.d1_databases ?? [], { binding: 'DB', database_name: 'email-labeller', database_id: '00000000-0000-0000-0000-000000000000' }]
  }
  // The build writes the D1 migrations next to the Worker. Wrangler resolves `migrations_dir` from the config's folder.
  for (const database of config.d1_databases) {
    if (database.migrations_dir) database.migrations_dir = resolve(output, database.migrations_dir)
  }
  await writeFile(resolve(directory, 'wrangler.json'), JSON.stringify(config))
  await writeFile(resolve(directory, '.dev.vars'), [
    `GOOGLE_CLIENT_SECRET=${oauth.clientSecret}`, `VITEHUB_CONNECTIONS_KEY=${randomBytes(32).toString('base64url')}`,
    `TYPESAFE_API_KEY=${typesafeKey}`, `VITEHUB_SECRET=${token}`,
    `LABELLER_WEBHOOK_URL=${fixture}/hooks/mail`, `LABELLER_WEBHOOK_SECRET=${secrets.mail}`,
    `LABELLER_ALERTS_WEBHOOK_URL=${fixture}/hooks/alerts`, `LABELLER_ALERTS_WEBHOOK_SECRET=${secrets.alerts}`, '',
  ].join('\n'), { mode: 0o600 })
  // Wrangler needs a fixed free port; the fixture owns and releases the probe first.
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  base = `http://127.0.0.1:${port}`
  // The Webhooks deliveries table, from the migration the build copies next to the Worker, as `pnpm run deploy` applies it.
  const migrate = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'migrations', 'apply', 'DB', '--local',
    '--config', resolve(directory, 'wrangler.json'), '--persist-to', resolve(directory, 'state')], { encoding: 'utf8', env: { ...process.env, CI: '1' } })
  assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr)
  // `--test-scheduled` serves `/cdn-cgi/handler/scheduled`, which fires a Cron Trigger by hand.
  worker = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--local', '--config', resolve(directory, 'wrangler.json'),
    '--ip', '127.0.0.1', '--port', String(port), '--persist-to', resolve(directory, 'state'), '--test-scheduled'], { stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', chunk => { logs += chunk })
  const deadline = Date.now() + 30_000
  while (true) {
    if (worker.exitCode !== null) throw new Error(logs)
    const ready = await new Promise(resolve => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('error', () => resolve(false))
    })
    if (ready) break
    if (Date.now() > deadline) throw new Error(logs)
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  // Connect Google as in production: the Console starts the sign-in, Google sends the browser to the app's callback with
  // a code, and the app exchanges it at the fixture's token endpoint.
  const { url } = await rpc('connections.connect', { name: 'google' })
  authorization = new URL(url)
  const callback = await fetch(`${base}/_vitehub/connections/callback?code=${oauth.code}&state=${authorization.searchParams.get('state')}`)
  assert.equal(callback.status, 200, `${await callback.text()}\n${logs}`)
})

after(async () => {
  if (worker && worker.exitCode === null) { worker.kill('SIGTERM'); await once(worker, 'exit') }
  if (server) await new Promise(resolve => server.close(resolve))
  if (entry) await rm(entry, { force: true })
  if (directory) await rm(directory, { recursive: true, force: true })
})

/**
 * Waits for the fixture's receiver to get a delivery with `x-vitehub-event: <event>`, checks its HMAC-SHA256 signature
 * against the receiver's secret, and returns the parsed body.
 */
async function receivedHook(event) {
  const deadline = Date.now() + 30_000
  while (true) {
    const hook = hooks.find(hook => hook.headers['x-vitehub-event'] === event)
    if (hook) {
      const signature = createHmac('sha256', secrets[hook.webhook]).update(hook.body).digest('hex')
      assert.equal(hook.headers['x-hub-signature-256'], `sha256=${signature}`, `${event}: the signature does not match the ${hook.webhook} secret`)
      return JSON.parse(hook.body)
    }
    assert.ok(Date.now() < deadline, `No ${event} webhook arrived within 30 seconds\n${logs}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function api(path, body) {
  const response = await fetch(`${base}/api/${path}`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(response.status, 200, logs)
  return response.json()
}

test('preview uses ordered rules through the Gmail API without Gmail writes in live mode', async () => {
  const preview = await api('preview', { max: 5 })
  assert.equal(preview.failed, 0)
  assert.equal(preview.processed, 5)
  assert.deepEqual(preview.decisions.map(({ messageId, result }) => [messageId, result.label]), [
    ['bot', 'GitHub/Bots'], ['github', 'GitHub'], ['published', 'Dev Services'], ['staged', 'Dev Services'], ['promotions', 'Promotions'],
  ])
  assert.ok(calls.includes('GET messages/:id'))
  assert.equal(calls.some(route => route.startsWith('POST') || route.startsWith('PATCH')), false)
})

test('Connect asks Google for gmail.modify and exchanges the code once', () => {
  assert.equal(authorization.origin + authorization.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(authorization.searchParams.get('client_id'), oauth.clientId)
  assert.equal(authorization.searchParams.get('redirect_uri'), `${base}/_vitehub/connections/callback`)
  assert.ok(authorization.searchParams.get('scope').split(' ').includes('https://www.googleapis.com/auth/gmail.modify'))
  assert.equal(authorization.searchParams.get('access_type'), 'offline')
  // The fixture's Gmail API answers 401 without the Connection's access token, so every Gmail call above carried it.
  assert.deepEqual(tokenRequests.map(({ grant_type, code }) => [grant_type, code]), [['authorization_code', oauth.code]])
})

test('the Console sees the google Connection as connected', async () => {
  const connections = await rpc('connections.list', {})
  const google = (connections.items ?? connections).find(item => item.name === 'google')
  assert.equal(google?.status, 'connected', JSON.stringify(connections))
})

test('the admin Operations run through signed Console calls only', async () => {
  const preview = await rpc('labeller.preview', { max: 2 })
  assert.deepEqual(preview.decisions.map(({ messageId, result }) => [messageId, result.label]), [['bot', 'GitHub/Bots'], ['github', 'GitHub']])
  const plan = await rpc('labeller.labels', {})
  assert.equal(calls.some(route => route === 'POST labels' || route === 'PATCH labels/:id'), false, JSON.stringify(plan))
  const unsigned = await rpc('labeller.preview', { max: 2 }, { signed: false })
  assert.equal(unsigned.status, 401, logs)
})

test('previews send no webhook', async () => {
  await api('preview', { ids: ['bot'] })
  // sendWebhook() stores a delivery before it returns, so an empty list means no send happened.
  assert.deepEqual(await rpc('webhooks.deliveries', { webhook: 'mail' }), [])
  assert.equal(hooks.length, 0, JSON.stringify(hooks))
})

test('cleanup sends nothing when all trash requests return 404', async () => {
  const { cleanup } = await api('cleanup', {})
  assert.equal(cleanup.applied, true)
  assert.deepEqual(cleanup.rules.map(({ rule, query }) => [rule, query]), [
    ['promotions', 'label:"Promotions" older_than:14d -is:starred -in:trash'],
    ['security', 'label:"Security" older_than:30d -is:starred -in:trash'],
  ])
  assert.equal(calls.filter(route => route === 'POST messages/:id/trash').length, 3)
  assert.deepEqual(await rpc('webhooks.deliveries', { webhook: 'mail' }), [])
  assert.equal(hooks.length, 0)
})

test('health reads Channel state and keeps errors and message IDs private', async () => {
  assert.equal((await api('sync', {})).synced, true)
  assert.equal((await api('sync', {})).synced, true)
  assert.ok(calls.includes('GET history'))
  const publicResponse = await fetch(`${base}/api/health`)
  assert.equal(publicResponse.status, 200, logs)
  const health = await publicResponse.json()
  assert.equal(health.status, 'ok')
  assert.equal('skipped' in health, false)
  const admin = await fetch(`${base}/api/health`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(admin.status, 200, logs)
  assert.deepEqual((await admin.json()).skipped, [])
})

test('admin routes refuse a wrong bearer token', async () => {
  const response = await fetch(`${base}/api/sync`, { method: 'POST', headers: { authorization: 'Bearer wrong' } })
  assert.equal(response.status, 401, logs)
  assert.equal(response.headers.get('www-authenticate'), 'Bearer')
  assert.equal((await response.json()).data.code, 'ENV_SERVICE_TOKEN_INVALID')
})

test('backfill applies the rule label and its trash action', async () => {
  const backfill = await api('backfill', { ids: ['bot'] })
  assert.equal(backfill.failed, 0)
  assert.deepEqual(backfill.decisions.map(({ messageId, result }) => [messageId, result.label]), [['bot', 'GitHub/Bots']])
  // The preset's hook runs once per message: one label write and one move to Trash.
  assert.deepEqual(writes.filter(([, id]) => id === 'bot'), [['modify', 'bot', ['GitHub/Bots']], ['trash', 'bot']])
  // The owner hears what happened, without the subject, sender, or body.
  assert.deepEqual(await receivedHook('mail.labelled'), {
    event: 'mail.labelled', messageId: 'bot', threadId: 'bot', label: 'GitHub/Bots', rule: 'deleteGithubBots', confidence: null,
    archived: false, trashed: true, text: 'Labelled a message GitHub/Bots by rule deleteGithubBots and moved it to Trash.',
  })
  assert.equal(hooks.filter(hook => hook.webhook === 'mail').length, 1, JSON.stringify(hooks))
})

test('without LABELLER_GATEWAY, Jev runs on TypeSafe directly with TYPESAFE_API_KEY', async () => {
  const backfill = await api('backfill', { ids: ['jev'] })
  // The fixture refuses the question, so the message fails and Gmail doesn't change.
  assert.equal(backfill.failed, 1)
  assert.equal(writes.some(([, id]) => id === 'jev'), false)
  assert.ok(jevRequests.length > 0, logs)
  assert.ok(jevRequests.every(({ authorization }) => authorization?.includes(typesafeKey)), JSON.stringify(jevRequests))
})

test('cleanup counts confirmed trash writes, not missing search matches', async () => {
  cleanupSucceeds = true
  await api('cleanup', {})
  assert.deepEqual(await receivedHook('cleanup.completed'), {
    event: 'cleanup.completed', trashed: 1, rules: [{ rule: 'promotions', trashed: 1 }],
    text: 'Cleanup moved 1 message to Trash: promotions 1.',
  })
})

async function flushAlert(event) {
  const deadline = Date.now() + 30_000
  let pending
  while (!(pending = (await rpc('webhooks.pending', { webhook: 'alerts' })).find(delivery => delivery.event === event))) {
    assert.ok(Date.now() < deadline, `No ${event} delivery within 30 seconds\n${logs}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const { body } = await rpc('webhooks.get', { id: pending.id })
  assert.ok(body, `No stored body for ${event}`)
  assert.equal(JSON.stringify(body).includes(privateExcerpt), false)
  await rpc('webhooks.flush', { id: pending.id })
  const alert = await receivedHook(event)
  assert.equal(JSON.stringify(alert).includes(privateExcerpt), false)
  assert.equal(typeof alert.text, 'string')
  return alert
}

test('a failing poll Schedule sends a signed schedule.failed alert', async () => {
  historyFails = true
  try {
    // Fires the Worker's scheduled handler for the poll's cron, as Cloudflare does every five minutes.
    // The handler throws, so Wrangler answers 500.
    const fired = await fetch(`${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/5 * * * *')}`)
    assert.equal(fired.status, 500, logs)
    const alert = await flushAlert('schedule.failed')
    assert.equal(alert.event, 'schedule.failed')
    assert.equal(alert.schedule, 'gmail')
    assert.equal(alert.error.message, 'Gmail poll failed (HTTP 500)')
  }
  finally { historyFails = false }
})

test('a failed live invocation sends a signed alert without the classifier error', async () => {
  historyIncludesJev = true
  const previousRequests = jevRequests.length
  await fetch(`${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/5 * * * *')}`)
  assert.ok(jevRequests.length > previousRequests, logs)
  const alert = await flushAlert('invocation.failed')
  assert.equal(alert.event, 'invocation.failed')
  assert.equal(alert.agent, 'labeller')
  assert.equal(alert.error.message, 'Labeller invocation failed')
})
