import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'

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
// A line of the `jev` message's body. Jev's and Gmail's fixture errors below quote it, as provider errors can quote a
// request. It must never reach a webhook or a stored delivery.
const mailExcerpt = 'Meet me at the north gate at 7pm'
// While true, Gmail answers 500 to the history the poll Schedule reads, quoting the message.
let historyFails = false
// While true, the history the poll reads adds the `jev` message to the Inbox.
let historyAddsJev = false
// IDs that Gmail answers 404 to when cleanup moves them to Trash, as when the owner deleted them first.
const trashMissing = new Set()
// The messages that carry each label, for the cleanup rules' `label:"<name>"` searches.
const labelled = { Promotions: ['promotions', 'staged'], Security: ['published'] }
const labels = [
  { id: 'INBOX', name: 'INBOX', type: 'system' },
  { id: 'TRASH', name: 'TRASH', type: 'system' },
  { id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS', type: 'system' },
]
const fixtures = [
  ['bot', 'notifications@github.com', 'Re: issue', { 'X-GitHub-Sender': 'renovate[bot]' }],
  ['github', 'notifications@github.com', 'New issue', {}],
  ['published', 'support@npmjs.com', 'Successfully published package', {}],
  ['staged', 'support@npmjs.com', 'Successfully staged package', {}],
  ['promotions', 'Shop <offers@example.com>', 'Offer', { 'List-Unsubscribe': '<https://shop.example.com/unsubscribe>' }],
]
const toMessage = ([id, from, subject, headers, text = 'Fixture email']) => ({
  id, threadId: id, internalDate: '1793900000000', labelIds: id === 'promotions' ? ['INBOX', 'CATEGORY_PROMOTIONS'] : ['INBOX'],
  snippet: text, payload: { mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') },
    headers: Object.entries({ From: from, Subject: subject, ...headers }).map(([name, value]) => ({ name, value })) },
})
const messages = fixtures.map(toMessage)
// No rule matches this one, so Jev labels it. Only `ids` backfills read it.
const unmatched = toMessage(['jev', 'friend@example.com', 'Dinner on Friday?', {}, `${mailExcerpt}, bring the tickets.`])

/** Gmail REST API, `users/me/<path>`: one handler per method and resource. A thrown `status` is the HTTP answer. */
function gmail(method, path, body, query) {
  const [resource, id, action] = path.split('/').map(decodeURIComponent)
  const message = id && [...messages, unmatched].find(candidate => candidate.id === id)
  const route = `${method} ${resource}${id ? '/:id' : ''}${action ? `/${action}` : ''}`
  calls.push(route)
  switch (route) {
    case 'GET profile': return { emailAddress: 'fixture@example.com', historyId: '1' }
    case 'GET history':
      if (historyFails) throw new Error(`Fixture Gmail history outage near "${mailExcerpt}"`)
      if (historyAddsJev) return { historyId: '3', history: [{ id: '3', messagesAdded: [{ message: { id: 'jev', threadId: 'jev', labelIds: ['INBOX'] } }] }] }
      return { historyId: '2', history: [] }
    case 'GET labels': return { labels }
    case 'GET labels/:id': return labels.find(label => label.id === id)
    case 'POST labels': {
      const label = { id: `Label_${labels.length}`, name: body.name, type: 'user' }
      labels.push(label)
      return label
    }
    case 'GET messages': {
      const label = /label:"([^"]+)"/.exec(query.get('q') ?? '')?.[1]
      return { messages: (label ? labelled[label] ?? [] : messages.map(({ id }) => id)).map(id => ({ id })) }
    }
    case 'GET messages/:id': return message
    case 'POST messages/:id/modify':
      writes.push(['modify', id, body.addLabelIds?.map(labelId => labels.find(label => label.id === labelId)?.name)])
      return message
    // Gmail's documentation does not say what a batch with an unknown ID answers. This fake answers 404 and changes
    // nothing, so the library falls back to one `trash` request per message.
    case 'POST messages/:id':
      if (id !== 'batchModify' || !body.addLabelIds?.includes('TRASH')) break
      if (body.ids.some(item => trashMissing.has(item))) throw Object.assign(new Error('Requested entity was not found.'), { status: 404 })
      for (const item of body.ids) writes.push(['trash', item])
      return {}
    case 'POST messages/:id/trash':
      if (trashMissing.has(id)) throw Object.assign(new Error('Requested entity was not found.'), { status: 404 })
      writes.push(['trash', id])
      return message
  }
  throw new Error(`Unexpected Gmail request: ${route}`)
}

let server, fixture, entry, config, output, main, base, authorization
const workers = []

/** Calls an Operation on `POST /_vitehub/rpc/<name>`, signed as https://vitehub.dev/docs/console/signed-requests describes. */
async function rpc(name, input, { signed = true, app = main } = {}) {
  const url = new URL(`/_vitehub/rpc/${name}`, app.base)
  const body = JSON.stringify(input ?? {})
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
  assert.equal(reply.ok, true, `${name}: ${JSON.stringify(reply)}\n${app.logs}`)
  return reply.output
}

/**
 * Starts the built Worker under `wrangler dev` with `vars`, in its own folder with its own local D1, KV and Durable
 * Objects, and connects Google as in production: the Console starts the sign-in, Google sends the browser to the app's
 * callback with a code, and the app exchanges it at the fixture's token endpoint.
 */
async function startWorker(vars) {
  const directory = await mkdtemp(resolve('.wrangler/preview-test-'))
  const app = { directory, logs: '' }
  workers.push(app)
  const appConfig = structuredClone(config)
  appConfig.vars = { GOOGLE_CLIENT_ID: oauth.clientId, VITEHUB_CONSOLE_KEY_TEST: consolePublicKey,
    LABELLER_DRY_RUN: 'false', LABELLER_TRASH_ENABLED: 'true', LABELLER_CLEANUP_ENABLED: 'false', ...vars }
  await writeFile(resolve(directory, 'wrangler.json'), JSON.stringify(appConfig))
  await writeFile(resolve(directory, '.dev.vars'), [
    `GOOGLE_CLIENT_SECRET=${oauth.clientSecret}`, `VITEHUB_CONNECTIONS_KEY=${randomBytes(32).toString('base64url')}`,
    `TYPESAFE_API_KEY=${typesafeKey}`, `VITEHUB_SECRET=${token}`,
    `LABELLER_WEBHOOK_URL=${fixture}/hooks/mail`, `LABELLER_WEBHOOK_SECRET=${secrets.mail}`,
    `LABELLER_ALERTS_WEBHOOK_URL=${fixture}/hooks/alerts`, `LABELLER_ALERTS_WEBHOOK_SECRET=${secrets.alerts}`, '',
  ].join('\n'), { mode: 0o600 })
  // Wrangler needs fixed free ports, for the app and for devtools, so that two Workers can run at once.
  const [port, inspectorPort] = [await freePort(), await freePort()]
  app.base = `http://127.0.0.1:${port}`
  // The Webhooks deliveries table, from the migration the build copies next to the Worker, as `pnpm run deploy` applies it.
  const migrate = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'migrations', 'apply', 'DB', '--local',
    '--config', resolve(directory, 'wrangler.json'), '--persist-to', resolve(directory, 'state')], { encoding: 'utf8', env: { ...process.env, CI: '1' } })
  assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr)
  // `--test-scheduled` serves `/cdn-cgi/handler/scheduled`, which fires a Cron Trigger by hand.
  app.process = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--local', '--config', resolve(directory, 'wrangler.json'),
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspectorPort), '--persist-to', resolve(directory, 'state'),
    '--test-scheduled'], { stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [app.process.stdout, app.process.stderr]) stream.on('data', chunk => { app.logs += chunk })
  const deadline = Date.now() + 30_000
  while (true) {
    if (app.process.exitCode !== null) throw new Error(app.logs)
    const ready = await new Promise(resolve => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('error', () => resolve(false))
    })
    if (ready) break
    if (Date.now() > deadline) throw new Error(app.logs)
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  const { url } = await rpc('connections.connect', { name: 'google' }, { app })
  app.authorization = new URL(url)
  const callback = await fetch(`${app.base}/_vitehub/connections/callback?code=${oauth.code}&state=${app.authorization.searchParams.get('state')}`)
  assert.equal(callback.status, 200, `${await callback.text()}\n${app.logs}`)
  return app
}

/** A port that was free a moment ago. The probe owns and releases it first. */
async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  return port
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
        // A provider that rejects the input and quotes it back, as model APIs do.
        if (body.includes(mailExcerpt)) return reply(400, { error: { message: `Fixture TypeSafe cannot classify "${mailExcerpt}"` } })
        return reply(401, { error: { message: 'Fixture TypeSafe refuses every question' } })
      }
      const prefix = '/gmail/gmail/v1/users/me/'
      if (!url.pathname.startsWith(prefix)) return reply(404, { error: { message: `Unknown fixture path ${url.pathname}` } })
      if (request.headers.authorization !== `Bearer ${accessToken}`) return reply(401, { error: { message: 'Missing access token' } })
      reply(200, gmail(request.method, url.pathname.slice(prefix.length), body ? JSON.parse(body) : undefined, url.searchParams))
    } catch (error) { reply(error.status ?? 500, { error: { message: String(error) } }) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  fixture = `http://127.0.0.1:${server.address().port}`

  output = resolve(process.env.LABELLER_TEST_OUTPUT || '.output/server')
  config = JSON.parse(await readFile(resolve(output, 'wrangler.json'), 'utf8'))
  // The Worker calls Google's and TypeSafe's fixed URLs. This entry, next to the built one so Wrangler finds its modules,
  // sends those requests to the fixture server and leaves the rest alone.
  entry = resolve(output, `preview-test-${process.pid}.mjs`)
  const built = `./${config.main.replace(/^\.\//, '')}`
  await writeFile(entry, `import worker from ${JSON.stringify(built)}
export * from ${JSON.stringify(built)}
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
  // A build without CLOUDFLARE_D1_DATABASE_ID has no `DB` binding. Local D1 takes any ID.
  if (!config.d1_databases?.some(database => database.binding === 'DB')) {
    config.d1_databases = [...config.d1_databases ?? [], { binding: 'DB', database_name: 'email-labeller', database_id: '00000000-0000-0000-0000-000000000000' }]
  }
  // The build writes the D1 migrations next to the Worker. Wrangler resolves `migrations_dir` from the config's folder.
  for (const database of config.d1_databases) {
    if (database.migrations_dir) database.migrations_dir = resolve(output, database.migrations_dir)
  }

  main = await startWorker({})
  base = main.base
  authorization = main.authorization
})

after(async () => {
  for (const app of workers) {
    if (app.process && app.process.exitCode === null) { app.process.kill('SIGTERM'); await once(app.process, 'exit') }
    await rm(app.directory, { recursive: true, force: true })
  }
  if (server) await new Promise(resolve => server.close(resolve))
  if (entry) await rm(entry, { force: true })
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
    assert.ok(Date.now() < deadline, `No ${event} webhook arrived within 30 seconds\n${workers.map(app => app.logs).join('\n')}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function api(path, body, { app = main } = {}) {
  const response = await fetch(`${app.base}/api/${path}`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(response.status, 200, app.logs)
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
  assert.equal(unsigned.status, 401, main.logs)
})

test('previews send no webhook', async () => {
  await api('preview', { ids: ['bot'] })
  // sendWebhook() stores a delivery before it returns, so an empty list means no send happened.
  assert.deepEqual(await rpc('webhooks.deliveries', { webhook: 'mail' }), [])
  assert.equal(hooks.length, 0, JSON.stringify(hooks))
})

test('disabled cleanup returns the upstream preview without trashing messages', async () => {
  const { cleanup } = await api('cleanup', {})
  assert.equal(cleanup.applied, false)
  assert.deepEqual(cleanup.rules.map(({ rule, query }) => [rule, query]), [
    ['promotions', 'label:"Promotions" older_than:14d -is:starred -in:trash'],
    ['security', 'label:"Security" older_than:30d -is:starred -in:trash'],
  ])
  assert.equal(calls.includes('POST messages/:id/trash'), false)
})

test('health reads Channel state and keeps errors and message IDs private', async () => {
  assert.equal((await api('sync', {})).synced, true)
  assert.equal((await api('sync', {})).synced, true)
  assert.ok(calls.includes('GET history'))
  const publicResponse = await fetch(`${base}/api/health`)
  assert.equal(publicResponse.status, 200, main.logs)
  const health = await publicResponse.json()
  assert.equal(health.status, 'ok')
  assert.equal('skipped' in health, false)
  const admin = await fetch(`${base}/api/health`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(admin.status, 200, main.logs)
  assert.deepEqual((await admin.json()).skipped, [])
})

test('admin routes refuse a wrong bearer token', async () => {
  const response = await fetch(`${base}/api/sync`, { method: 'POST', headers: { authorization: 'Bearer wrong' } })
  assert.equal(response.status, 401, main.logs)
  assert.equal(response.headers.get('www-authenticate'), 'Bearer')
  assert.equal((await response.json()).data.code, 'ENV_SERVICE_TOKEN_INVALID')
})

test('backfill applies the rule label and its trash action', async () => {
  const backfill = await api('backfill', { ids: ['bot'] })
  assert.equal(backfill.failed, 0)
  assert.deepEqual(backfill.decisions.map(({ messageId, result }) => [messageId, result.label]), [['bot', 'GitHub/Bots']])
  // The preset's hook coalesces the label write and move to Trash into one modify request.
  assert.deepEqual(writes.filter(([, id]) => id === 'bot'), [['modify', 'bot', ['GitHub/Bots', 'TRASH']]])
  // The owner hears what happened, without the subject, sender, or body.
  assert.deepEqual(await receivedHook('mail.labelled'), {
    event: 'mail.labelled', messageId: 'bot', threadId: 'bot', label: 'GitHub/Bots', rule: 'deleteGithubBots', confidence: null,
    archived: false, trashed: true, text: 'Labelled a message GitHub/Bots by rule deleteGithubBots and moved it to Trash.',
  })
  assert.equal(hooks.filter(hook => hook.webhook === 'mail').length, 1, JSON.stringify(hooks))
  // Repeated replay calls with relabel on and off reuse cached agents cleanly.
  const relabelled = await api('backfill', { ids: ['bot'], relabel: true })
  assert.equal(relabelled.failed, 0)
  assert.deepEqual(relabelled.decisions.map(({ messageId, result }) => [messageId, result.label]), [['bot', 'GitHub/Bots']])
})

test('without LABELLER_GATEWAY, Jev runs on TypeSafe directly with TYPESAFE_API_KEY', async () => {
  const backfill = await api('backfill', { ids: ['jev'] })
  // The fixture refuses the question, so the message fails and Gmail doesn't change.
  assert.equal(backfill.failed, 1)
  assert.equal(writes.some(([, id]) => id === 'jev'), false)
  assert.ok(jevRequests.length > 0, main.logs)
  assert.ok(jevRequests.every(({ authorization }) => authorization?.includes(typesafeKey)), JSON.stringify(jevRequests))
})

/** Waits for the `alerts` webhook's waiting delivery of `event`, which it holds for a minute of quiet before it sends. */
async function pendingAlert(event, { timeout = 30_000 } = {}) {
  const deadline = Date.now() + timeout
  while (true) {
    const pending = (await rpc('webhooks.pending', { webhook: 'alerts' })).find(delivery => delivery.event === event)
    if (pending || Date.now() > deadline) return pending
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

/** Asserts that the `alerts` webhook's stored deliveries, waiting or sent, and what the receiver got never quote the message. */
async function assertNoMailText(event) {
  const stored = [...await rpc('webhooks.pending', { webhook: 'alerts' }), ...await rpc('webhooks.deliveries', { webhook: 'alerts' })]
  assert.ok(stored.some(delivery => delivery.event === event), JSON.stringify(stored))
  assert.equal(JSON.stringify(stored).includes(mailExcerpt), false, `A stored ${event} delivery quotes the message: ${JSON.stringify(stored)}`)
  const received = hooks.filter(hook => hook.headers['x-vitehub-event'] === event)
  assert.ok(received.length > 0)
  for (const hook of received) assert.equal(hook.body.includes(mailExcerpt), false, `The ${event} alert quotes the message: ${hook.body}`)
}

test('a failing poll Schedule sends a signed schedule.failed alert without the provider error text', async () => {
  historyFails = true
  try {
    // Fires the Worker's scheduled handler for the poll's cron, as Cloudflare does every five minutes.
    // The handler throws, so Wrangler answers 500.
    const fired = await fetch(`${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/5 * * * *')}`)
    assert.equal(fired.status, 500, main.logs)
    // The alerts webhook waits a minute for more failures. Deliver the pending alert now instead.
    const pending = await pendingAlert('schedule.failed')
    assert.ok(pending, `No schedule.failed delivery within 30 seconds\n${main.logs}`)
    await rpc('webhooks.flush', { id: pending.id })
    const alert = await receivedHook('schedule.failed')
    assert.equal(alert.event, 'schedule.failed')
    assert.equal(alert.schedule, 'gmail')
    // The code and HTTP status of Gmail's answer, not Gmail's error message.
    assert.deepEqual(alert.error, { message: 'CHANNEL_GMAIL_REQUEST_FAILED (HTTP 500)', code: 'CHANNEL_GMAIL_REQUEST_FAILED' })
    assert.equal(typeof alert.text, 'string')
    await assertNoMailText('schedule.failed')
  }
  finally { historyFails = false }
})

// After the Schedule test: the poll retries the failed `jev` before it reads the history.
test('a failed Agent Invocation keeps mail text out of the journal and signed alert', async () => {
  // The poll finds `jev` in the Inbox, and TypeSafe rejects it with an error that quotes the message.
  historyAddsJev = true
  const asked = jevRequests.length
  try {
    let pending
    // A failed message is tried again on the next sync, so a few syncs are enough for the alert.
    for (let attempt = 0; attempt < 3 && !pending; attempt++) {
      await fetch(`${base}/api/sync`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      pending = await pendingAlert('invocation.failed', { timeout: 5_000 })
    }
    assert.ok(pending, `No invocation.failed delivery\n${main.logs}`)
    assert.ok(jevRequests.length > asked, 'The sync never asked TypeSafe about jev')
    await rpc('webhooks.flush', { id: pending.id })
    const alert = await receivedHook('invocation.failed')
    assert.equal(alert.agent, 'labeller')
    assert.deepEqual(alert.error, { message: 'APIError (HTTP 400)' })
    await assertNoMailText('invocation.failed')
    const record = await rpc('invocations.get', { id: alert.invocationId })
    assert.equal(record.invocation.status, 'failed')
    assert.deepEqual(record.invocation.error, { message: 'APIError (HTTP 400)', status: 400 })
    assert.ok(record.observations.length > 0, 'Expected a persisted invocation trace')
    assert.equal(JSON.stringify(record).includes(mailExcerpt), false, 'Invocation journal retained mail text')
  }
  finally { historyAddsJev = false }
})

// A second Worker with LABELLER_CLEANUP_ENABLED=true, so cleanup moves mail to Trash. The first one keeps cleanup off.
describe('enabled cleanup', () => {
  let app
  before(async () => { app = await startWorker({ LABELLER_CLEANUP_ENABLED: 'true' }) })
  const cleanupEvents = async () => (await rpc('webhooks.deliveries', { webhook: 'mail' }, { app }))
    .filter(delivery => delivery.event === 'cleanup.completed')

  test('sends no cleanup.completed when Gmail no longer has any of the matches', async () => {
    for (const ids of Object.values(labelled)) for (const id of ids) trashMissing.add(id)
    try {
      const { cleanup } = await api('cleanup', {}, { app })
      assert.equal(cleanup.applied, true)
      assert.deepEqual(cleanup.rules.map(({ rule, messageIds }) => [rule, messageIds]), [['promotions', ['promotions', 'staged']], ['security', ['published']]])
      // sendWebhook() stores a delivery before it returns, so an empty list means no send happened.
      assert.deepEqual(await cleanupEvents(), [])
    }
    finally { trashMissing.clear() }
  })

  test('cleanup.completed counts only the messages Gmail moved to Trash', async () => {
    trashMissing.add('staged').add('published')
    try {
      const before = writes.length
      const earlier = new Set((await cleanupEvents()).map(delivery => delivery.id))
      await api('cleanup', {}, { app })
      assert.deepEqual(writes.slice(before), [['trash', 'promotions']])
      const expected = { event: 'cleanup.completed', trashed: 1, rules: [{ rule: 'promotions', trashed: 1 }],
        text: 'Cleanup moved 1 message to Trash: promotions 1.' }
      assert.deepEqual((await cleanupEvents()).filter(delivery => !earlier.has(delivery.id)).map(delivery => delivery.body), [expected])
      assert.deepEqual(await receivedHook('cleanup.completed'), expected)
    }
    finally { trashMissing.clear() }
  })
})

// A third Worker whose first Agent work is an admin replay: no poll, push or preview has loaded the Agent host yet.
describe('a Worker that has handled no mail yet', () => {
  let app
  before(async () => { app = await startWorker({}) })

  test('backfill reaches Gmail through the google Connection and labels the message', async () => {
    const backfill = await api('backfill', { ids: ['github'] }, { app })
    assert.equal(backfill.failed, 0, app.logs)
    assert.deepEqual(backfill.decisions.map(({ messageId }) => messageId), ['github'])
    assert.equal(writes.filter(([action, id]) => action === 'modify' && id === 'github').length, 1, JSON.stringify(writes))
  })
})
