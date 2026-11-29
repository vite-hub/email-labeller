/**
 * What a failure alert may say about an error: its code, its class name, and its HTTP status. Never its message:
 * Gmail and Jev put parts of the request in their error messages, and that can be an excerpt of a message.
 */
export interface SafeFailure {
  message: string
  code?: string
  status?: number
}

// One word, such as GMAIL_REQUEST_FAILED or AI_APICallError. Free text has spaces and fails it.
const token = /^[A-Z][\w.:-]{0,63}$/i

/**
 * The alert fields of `error`, from it and its `cause` chain: the first code, class name, and HTTP status. Takes a thrown
 * value or the error record that ViteHub stores for a failed Agent Invocation.
 */
export function safeFailure(error: unknown): SafeFailure {
  let code: string | undefined
  let name: string | undefined
  let status: number | undefined
  const seen = new Set<object>()
  let current = error
  while (isRecord(current) && !seen.has(current) && seen.size < 8) {
    seen.add(current)
    code ??= tokenOf(current.code)
    const currentName = tokenOf(current.name)
    if (currentName !== 'Error' && currentName !== 'AggregateError') name ??= currentName
    status ??= httpStatus(current.status) ?? httpStatus(current.statusCode)
    // A poll that fails for several Agents throws an AggregateError. Its first error stands for it.
    current = current.cause ?? (Array.isArray(current.errors) ? current.errors[0] : undefined)
  }
  const label = code ?? name ?? 'Error'
  return {
    message: status === undefined ? label : `${label} (HTTP ${status})`,
    ...code && { code },
    ...status !== undefined && { status },
  }
}

/** The error a Schedule rethrows, so that `schedule.failed` carries `safeFailure()` fields only. */
export class SafeFailureError extends Error {
  override name = 'SafeFailureError'
  readonly code?: string
  readonly status?: number

  constructor(failure: SafeFailure) {
    super(failure.message)
    if (failure.code) this.code = failure.code
    if (failure.status !== undefined) this.status = failure.status
  }
}

/**
 * Runs a Schedule handler. A failure goes to the log whole and reaches the `alerts` webhook as `safeFailure()`, because
 * ViteHub puts the message of whatever the handler throws in the `schedule.failed` body.
 */
export async function withSafeFailure(schedule: string, handler: () => Promise<void>) {
  try {
    await handler()
  }
  catch (error) {
    console.error(`[labeller] The ${schedule} Schedule failed:`, error)
    throw new SafeFailureError(safeFailure(error))
  }
}

function tokenOf(value: unknown) {
  return typeof value === 'string' && token.test(value) ? value : undefined
}

function httpStatus(value: unknown) {
  const status = typeof value === 'string' ? Number(value) : value
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
