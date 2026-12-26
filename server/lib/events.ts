import type { CleanupLabellerResult, LabellerOptions } from 'vite-hub/presets/labeller'
import { sendWebhook } from 'vite-hub/webhooks'

/** What a live labelling pass did to one message. Metadata only: no subject, sender or body. */
export interface MailLabelled {
  event: 'mail.labelled'
  messageId: string
  threadId: string
  label: string
  /** The rule that chose the label, or `null` when Jev chose it. */
  rule: string | null
  /** Jev's confidence, or `null` when a rule chose the label. */
  confidence: number | null
  archived: boolean
  trashed: boolean
  text: string
}

export interface CleanupCompleted {
  event: 'cleanup.completed'
  trashed: number
  rules: { rule: string, trashed: number }[]
  text: string
}

type EffectOptions = Pick<LabellerOptions, 'labels' | 'rules' | 'minConfidence' | 'trashEnabled'> & Partial<Pick<LabellerOptions, 'actions'>>

/**
 * The label and actions the labeller preset applies for `result`, or `undefined` when it applies none.
 * Mirrors the preset's `agent:finish` hook, which does not report what it did.
 */
export function labelEffect(result: unknown, options: EffectOptions) {
  if (!isRecord(result)) return
  const raw = result.label
  const choice = typeof raw === 'string' ? raw : isRecord(raw) && typeof raw.choice === 'string' ? raw.choice : undefined
  if (!choice || choice === 'none' || !Object.hasOwn(options.labels, choice)) return
  const confidence = typeof raw === 'string' ? null : isRecord(raw) && isConfidence(raw.confidence) ? raw.confidence : undefined
  if (confidence === undefined || (confidence ?? 1) < options.minConfidence) return
  const ruleName = typeof result.rule === 'string' && Object.hasOwn(options.rules, result.rule) ? result.rule : null
  const rule = ruleName ? options.rules[ruleName] : undefined
  const action = { ...options.actions?.[choice] }
  if (rule?.label === choice) {
    for (const key of ['archive', 'read', 'star', 'trash'] as const) {
      if (rule[key] !== undefined) action[key] = rule[key]
    }
  }
  return {
    label: choice,
    rule: ruleName,
    confidence,
    archived: action.archive === true,
    trashed: action.trash === true && options.trashEnabled,
  }
}

export function mailLabelled(message: { id: string, threadId: string }, effect: NonNullable<ReturnType<typeof labelEffect>>): MailLabelled {
  const by = effect.rule ? `rule ${effect.rule}` : `Jev (${Math.round((effect.confidence ?? 1) * 100)}%)`
  const then = effect.trashed ? ' and moved it to Trash' : effect.archived ? ' and archived it' : ''
  return {
    event: 'mail.labelled',
    messageId: message.id,
    threadId: message.threadId,
    ...effect,
    text: `Labelled a message ${effect.label} by ${by}${then}.`,
  }
}

/**
 * The `cleanup.completed` body, or `undefined` when the run trashed nothing. `trashed` holds the IDs in the Trash
 * requests that Gmail accepted: the result also lists matches that were gone by then. A message that two rules match
 * counts once, for the first.
 */
export function cleanupCompleted(result: CleanupLabellerResult, trashed: ReadonlySet<string>): CleanupCompleted | undefined {
  if (!result.applied) return
  const counted = new Set<string>()
  const rules = result.rules.flatMap((rule) => {
    const ids = rule.messageIds.filter(id => trashed.has(id) && !counted.has(id))
    for (const id of ids) counted.add(id)
    return ids.length ? [{ rule: rule.rule, trashed: ids.length }] : []
  })
  if (!counted.size) return
  return {
    event: 'cleanup.completed',
    trashed: counted.size,
    rules,
    text: `Cleanup moved ${counted.size} ${counted.size === 1 ? 'message' : 'messages'} to Trash: ${rules.map(rule => `${rule.rule} ${rule.trashed}`).join(', ')}.`,
  }
}

let notInstalledLogged = false

/**
 * Sends one event to the `mail` webhook (server/webhooks/mail.ts). It never throws, so labelling and cleanup go on.
 * While LABELLER_WEBHOOK_URL is unset the webhook is off and this does nothing.
 */
export async function sendMailEvent(body: MailLabelled | CleanupCompleted) {
  if (!process.env.LABELLER_WEBHOOK_URL?.trim()) return
  try {
    const [error] = await sendWebhook('mail', body, { event: body.event })
    if (error && error.code !== 'WEBHOOKS_URL_UNSET') console.error(`[webhooks] ${body.event} not sent: ${error.code}: ${error.message}`)
  }
  catch (error) {
    // WEBHOOKS_NOT_INSTALLED: this code runs where the app's Webhooks are not loaded, such as a Vercel cron function.
    // Log it once per process instead of once per message.
    const notInstalled = isRecord(error) && error.code === 'WEBHOOKS_NOT_INSTALLED'
    if (notInstalled && notInstalledLogged) return
    if (notInstalled) notInstalledLogged = true
    console.error(`[webhooks] ${body.event} not sent:`, error)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isConfidence(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}
