import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineAgent } from 'vite-hub/agent'
import { labeller } from 'vite-hub/presets/labeller'
import config from '../labeller.config.ts'

const agent = defineAgent({ extends: labeller, options: { ...config, trashEnabled: false } })

function mail({ from, subject, headers = {}, labelIds = ['INBOX'] }) {
  return { attachments: [], body: '', cc: [], date: '2026-12-01T10:00:00.000Z', from, headers, id: 'm1', labelIds, snippet: '', subject, threadId: 't1', to: ['me@example.test'] }
}

async function decide(message) {
  const result = await agent.intercept({ context: { get: () => message } })
  return result?.label
}

const unsubscribe = { 'list-unsubscribe': '<https://news.example.test/u>' }

// [name, message, expected label]. `undefined` means no rule decides and the model is asked.
const cases = [
  // Mailing lists carry List-Id in every language.
  ...[['en', 'Weekly digest'], ['es', 'Resumen semanal'], ['de', 'Wochenübersicht'], ['fr', 'Lettre de la semaine'], ['pt', 'Resumo semanal'], ['it', 'Riepilogo settimanale'], ['nl', 'Weekoverzicht'], ['da', 'Ugens nyheder'], ['ja', '週刊ダイジェスト'], ['ar', 'الملخص الأسبوعي']]
    .map(([lang, subject]) => [`list ${lang}`, mail({ from: 'Editor <editor@list.example.test>', subject, headers: { 'list-id': '<digest.list.example.test>' } }), 'Newsletters']),
  // Delivery failures are left alone.
  ['bounce en', mail({ from: 'Mail Delivery Subsystem <mailer-daemon@mx.example.test>', subject: 'Undelivered Mail Returned to Sender', headers: { 'content-type': 'multipart/report; report-type=delivery-status; boundary="b"' } }), 'none'],
  ['bounce de', mail({ from: 'Mail Delivery System <postmaster@mx.example.test>', subject: 'Unzustellbare Nachricht', headers: { 'content-type': 'multipart/report; boundary="b"' } }), 'none'],
  ['bounce ja', mail({ from: 'Mail Delivery Subsystem <mailer-daemon@mx.example.test>', subject: '配信できませんでした', headers: { 'content-type': 'multipart/report; boundary="b"' } }), 'none'],
  ['bounce ar', mail({ from: 'Mail Delivery Subsystem <mailer-daemon@mx.example.test>', subject: 'تعذر تسليم الرسالة', headers: { 'content-type': 'multipart/report; boundary="b"' } }), 'none'],
  ['a report-like word in the subject is not a bounce', mail({ from: 'Ana <ana@mail.example.test>', subject: 'multipart/report', headers: { 'content-type': 'text/plain' } }), undefined],
  // Order mailboxes, in the form with and without a display name.
  ['orders es', mail({ from: 'Tienda <pedidos@shop.example.test>', subject: 'Tu pedido' }), 'Orders'],
  ['orders de', mail({ from: 'Laden <bestellung@shop.example.test>', subject: 'Ihre Bestellung' }), 'Orders'],
  ['orders fr', mail({ from: 'Boutique <commandes@shop.example.test>', subject: 'Votre commande' }), 'Orders'],
  ['orders pt', mail({ from: 'Loja <encomendas@shop.example.test>', subject: 'Seu pedido' }), 'Orders'],
  ['orders it', mail({ from: 'Negozio <ordini@shop.example.test>', subject: 'Il tuo ordine' }), 'Orders'],
  ['orders nl', mail({ from: 'Winkel <bestellingen@shop.example.test>', subject: 'Je bestelling' }), 'Orders'],
  ['orders da', mail({ from: 'Butik <ordrer@shop.example.test>', subject: 'Din ordre' }), 'Orders'],
  ['orders ja', mail({ from: 'ストア <orders@shop.example.test>', subject: 'ご注文ありがとうございます' }), 'Orders'],
  ['orders ar', mail({ from: 'متجر <orders@shop.example.test>', subject: 'تم استلام طلبك' }), 'Orders'],
  ['a bare address without a display name is left to the model', mail({ from: 'billing@shop.example.test', subject: 'Invoice' }), undefined],
  ['orders mailbox on a promotion-category receipt', mail({ from: 'Shop <orders@shop.example.test>', subject: 'Receipt and 10% off', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), 'Orders'],
  // Near misses: the mailbox name has to be the whole name before the @.
  ['reorder@ is not order@', mail({ from: 'Shop <reorder@shop.example.test>', subject: 'Back in stock' }), undefined],
  ['border@ is not order@', mail({ from: 'Sam <border@mail.example.test>', subject: 'Hello' }), undefined],
  ['x.orders@ is not orders@', mail({ from: 'Sam <sam.orders@mail.example.test>', subject: 'Hello' }), undefined],
  ['orders@ in a display name', mail({ from: '"orders@shop.example.test" <sam@mail.example.test>', subject: 'Hello' }), undefined],
  ['orders@ in the subject', mail({ from: 'Sam <sam@mail.example.test>', subject: 'orders@shop.example.test' }), undefined],
  ['unquoted orders@ in a display name', mail({ from: 'orders@shop.example.test <sam@mail.example.test>', subject: 'Hello' }), undefined],
  // Promotions need a marketing mailbox, Gmail's category and an unsubscribe header.
  ['promotion', mail({ from: 'Shop <deals@shop.example.test>', subject: '40% off', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), 'Promotions'],
  ['promotion es', mail({ from: 'Tienda <ofertas@shop.example.test>', subject: '40% menos', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), 'Promotions'],
  ['promotion de', mail({ from: 'Laden <angebote@shop.example.test>', subject: '40% Rabatt', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), 'Promotions'],
  ['category alone is not enough', mail({ from: 'Shop <info@shop.example.test>', subject: 'Your receipt', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), undefined],
  ['marketing mailbox without the category', mail({ from: 'Shop <deals@shop.example.test>', subject: '40% off', headers: unsubscribe }), undefined],
  ['marketing mailbox without unsubscribe', mail({ from: 'Shop <deals@shop.example.test>', subject: '40% off', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), undefined],
  ['bank notice in the promotions category', mail({ from: 'Bank <service@bank.example.test>', subject: 'Your statement', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), undefined],
  ['predeals@ is not deals@', mail({ from: 'Shop <predeals@shop.example.test>', subject: '40% off', headers: unsubscribe, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }), undefined],
  // Existing rules still apply.
  ['github', mail({ from: 'GitHub <notifications@github.com>', subject: 'New issue', headers: { 'x-github-sender': 'octocat' } }), 'GitHub'],
  ['npm publish', mail({ from: 'npm <support@npmjs.com>', subject: 'Successfully published pkg@1.0.0' }), 'Dev Services'],
  ['mail from a person', mail({ from: 'Ana <ana@mail.example.test>', subject: 'Lunch?' }), undefined],
]

for (const [name, message, expected] of cases) {
  test(name, async () => {
    assert.equal(await decide(message), expected)
  })
}
