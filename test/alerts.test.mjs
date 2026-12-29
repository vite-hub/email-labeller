import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanupCompleted, labelEffect, mailLabelled, sendMailEvent } from '../server/lib/events.ts'
import { SafeFailureError, safeFailure, withSafeFailure } from '../server/lib/failures.ts'

const mailText = 'Invoice 4411 from ana@example.com is overdue'

test('safeFailure never repeats free text from an error', () => {
  const error = Object.assign(new Error(mailText), { code: mailText, name: mailText, status: mailText })
  assert.deepEqual(safeFailure(error), { message: 'Error' })
  assert.deepEqual(safeFailure(mailText), { message: 'Error' })
  assert.deepEqual(safeFailure(undefined), { message: 'Error' })
  assert.deepEqual(safeFailure({ code: `GMAIL ${mailText}`, cause: { code: 'x'.repeat(65) } }), { message: 'Error' })
})

test('safeFailure takes the first code, class name and HTTP status along the cause chain', () => {
  class GatewayError extends Error {
    name = 'AI_APICallError'
  }
  const root = Object.assign(new Error(mailText), { code: 'GMAIL_REQUEST_FAILED', status: 500 })
  const wrapped = new GatewayError(mailText, { cause: root })
  wrapped.statusCode = '429'
  assert.deepEqual(safeFailure(new Error(mailText, { cause: wrapped })), {
    message: 'GMAIL_REQUEST_FAILED (HTTP 429)',
    code: 'GMAIL_REQUEST_FAILED',
    status: 429,
  })
  assert.deepEqual(safeFailure(wrapped), { message: 'GMAIL_REQUEST_FAILED (HTTP 429)', code: 'GMAIL_REQUEST_FAILED', status: 429 })
  assert.deepEqual(safeFailure(new GatewayError(mailText)), { message: 'AI_APICallError' })
  assert.deepEqual(safeFailure(new Error(mailText, { cause: new GatewayError(mailText) })), { message: 'AI_APICallError' })
  assert.deepEqual(safeFailure({ code: 'OUTER', cause: { code: 'INNER' } }), { message: 'OUTER', code: 'OUTER' })
  assert.deepEqual(safeFailure(new TypeError(mailText)), { message: 'TypeError' })
})

test('safeFailure reads the first error of an AggregateError and survives a cause cycle', () => {
  const first = Object.assign(new Error(mailText), { code: 'GMAIL_REQUEST_FAILED', status: 403 })
  const second = Object.assign(new Error(mailText), { code: 'OTHER', status: 500 })
  assert.deepEqual(safeFailure(new AggregateError([first, second], mailText)), {
    message: 'GMAIL_REQUEST_FAILED (HTTP 403)',
    code: 'GMAIL_REQUEST_FAILED',
    status: 403,
  })

  const a = new Error(mailText)
  const b = new Error(mailText, { cause: a })
  a.cause = b
  assert.deepEqual(safeFailure(a), { message: 'Error' })
})

test('safeFailure accepts only HTTP statuses', () => {
  for (const status of [99, 600, 404.5, Number.NaN, '', 'abc', null, true])
    assert.deepEqual(safeFailure({ code: 'E_FAIL', status }), { message: 'E_FAIL', code: 'E_FAIL' }, String(status))
  assert.deepEqual(safeFailure({ status: 100 }), { message: 'Error (HTTP 100)', status: 100 })
  assert.deepEqual(safeFailure({ status: 'abc', statusCode: 599 }), { message: 'Error (HTTP 599)', status: 599 })
})

test('withSafeFailure rethrows only the safe fields and logs the whole error', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const failure = Object.assign(new Error(mailText), { code: 'GMAIL_REQUEST_FAILED', status: 503 })
  await assert.rejects(withSafeFailure('gmail', async () => {
    throw failure
  }), (error) => {
    assert.ok(error instanceof SafeFailureError)
    assert.equal(error.name, 'SafeFailureError')
    assert.equal(error.message, 'GMAIL_REQUEST_FAILED (HTTP 503)')
    assert.equal(error.code, 'GMAIL_REQUEST_FAILED')
    assert.equal(error.status, 503)
    assert.equal(error.cause, undefined)
    assert.ok(!JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes('Invoice'))
    return true
  })
  assert.deepEqual(logged.mock.calls[0].arguments, ['[labeller] The gmail Schedule failed:', failure])

  await withSafeFailure('gmail', async () => {})
  assert.equal(logged.mock.callCount(), 1)
})

const options = {
  labels: { receipts: 'Receipts', newsletters: 'Newsletters', promos: 'Promotions' },
  rules: {
    stripe: { label: 'receipts', archive: true },
    digest: { label: 'newsletters', trash: true, archive: false },
  },
  actions: { newsletters: { archive: true }, promos: { trash: true } },
  minConfidence: 0.6,
  trashEnabled: true,
}

test('labelEffect reports nothing when the preset applies no label', () => {
  for (const result of [
    undefined,
    'receipts',
    {},
    { label: 'none' },
    { label: { choice: 'none', confidence: 1 } },
    { label: 'unknown' },
    { label: 'toString' },
    { label: { choice: 'receipts', confidence: 0.59 } },
    { label: { choice: 'receipts' } },
    { label: { choice: 'receipts', confidence: 1.2 } },
    { label: { choice: 'receipts', confidence: '0.9' } },
  ])
    assert.equal(labelEffect(result, options), undefined, JSON.stringify(result))
})

test('labelEffect names who chose the label and what the message got', () => {
  assert.deepEqual(labelEffect({ label: { choice: 'receipts', confidence: 0.6 } }, options), {
    label: 'receipts',
    rule: null,
    confidence: 0.6,
    archived: false,
    trashed: false,
  })
  assert.deepEqual(labelEffect({ label: 'receipts', rule: 'stripe' }, options), {
    label: 'receipts',
    rule: 'stripe',
    confidence: null,
    archived: true,
    trashed: false,
  })
  // A rule's own actions win over the label's defaults.
  assert.deepEqual(labelEffect({ label: 'newsletters', rule: 'digest' }, options), {
    label: 'newsletters',
    rule: 'digest',
    confidence: null,
    archived: false,
    trashed: true,
  })
  // A rule for another label, or one that no longer exists, changes nothing.
  assert.deepEqual(labelEffect({ label: 'receipts', rule: 'digest' }, options), {
    label: 'receipts',
    rule: 'digest',
    confidence: null,
    archived: false,
    trashed: false,
  })
  assert.equal(labelEffect({ label: 'newsletters', rule: 'removed' }, options).rule, null)
})

test('labelEffect reports a trash action only while trashing is on', () => {
  const result = { label: { choice: 'promos', confidence: 0.9 } }
  assert.equal(labelEffect(result, options).trashed, true)
  assert.equal(labelEffect(result, { ...options, trashEnabled: false }).trashed, false)
  assert.equal(labelEffect({ label: 'newsletters', rule: 'digest' }, { ...options, trashEnabled: false }).trashed, false)
  assert.equal(labelEffect(result, { ...options, actions: undefined }).trashed, false)
})

test('mailLabelled describes the pass with IDs and metadata only', () => {
  const message = { id: 'm1', threadId: 't1', subject: mailText }
  const byJev = mailLabelled(message, { label: 'receipts', rule: null, confidence: 0.876, archived: true, trashed: false })
  assert.deepEqual(byJev, {
    event: 'mail.labelled',
    messageId: 'm1',
    threadId: 't1',
    label: 'receipts',
    rule: null,
    confidence: 0.876,
    archived: true,
    trashed: false,
    text: 'Labelled a message receipts by Jev (88%) and archived it.',
  })
  const effect = { label: 'newsletters', rule: 'digest', confidence: null, archived: true, trashed: true }
  assert.equal(mailLabelled(message, effect).text, 'Labelled a message newsletters by rule digest and moved it to Trash.')
  assert.equal(mailLabelled(message, { ...effect, archived: false, trashed: false }).text, 'Labelled a message newsletters by rule digest.')
})

test('cleanupCompleted counts each confirmed message once and stays quiet when nothing was trashed', () => {
  const rules = [
    { rule: 'promos-30d', query: 'label:"Promotions"', messageIds: ['a', 'b', 'gone'], trashedIds: ['a', 'b'] },
    { rule: 'old-newsletters', query: 'label:"Newsletters"', messageIds: ['b', 'c'], trashedIds: ['b', 'c'] },
    { rule: 'nothing-left', query: 'label:"Empty"', messageIds: ['gone'], trashedIds: [] },
  ]
  assert.deepEqual(cleanupCompleted({ applied: true, rules }), {
    event: 'cleanup.completed',
    trashed: 3,
    rules: [{ rule: 'promos-30d', trashed: 2 }, { rule: 'old-newsletters', trashed: 1 }],
    text: 'Cleanup moved 3 messages to Trash: promos-30d 2, old-newsletters 1.',
  })
  assert.equal(cleanupCompleted({ applied: true, rules: [{ rule: 'old-newsletters', query: 'label:"Newsletters"', messageIds: ['b', 'c'], trashedIds: ['c'] }] }).text, 'Cleanup moved 1 message to Trash: old-newsletters 1.')
  assert.equal(cleanupCompleted({ applied: true, rules: [{ rule: 'nothing-left', query: 'label:"Empty"', messageIds: ['gone'], trashedIds: [] }] }), undefined)
  assert.equal(cleanupCompleted({ applied: false, rules }), undefined)
})

test('sendMailEvent is a no-op while LABELLER_WEBHOOK_URL is unset or blank', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const previous = process.env.LABELLER_WEBHOOK_URL
  t.after(() => {
    if (previous === undefined) delete process.env.LABELLER_WEBHOOK_URL
    else process.env.LABELLER_WEBHOOK_URL = previous
  })
  const event = mailLabelled({ id: 'm1', threadId: 't1' }, {
    label: 'receipts', rule: null, confidence: 0.9, archived: false, trashed: false,
  })

  delete process.env.LABELLER_WEBHOOK_URL
  await sendMailEvent(event)
  process.env.LABELLER_WEBHOOK_URL = '   '
  await sendMailEvent(event)
  assert.equal(logged.mock.callCount(), 0)

  // Once a URL is configured, sendMailEvent calls sendWebhook and logs WEBHOOKS_NOT_INSTALLED once.
  process.env.LABELLER_WEBHOOK_URL = 'https://example.com/hook'
  await sendMailEvent(event)
  await sendMailEvent(event)
  assert.equal(logged.mock.callCount(), 1)
})
