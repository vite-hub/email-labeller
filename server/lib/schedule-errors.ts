export function scheduleFailure(summary: string, error: unknown): Error {
  const status = error && typeof error === 'object'
    ? ('status' in error ? error.status : 'statusCode' in error ? error.statusCode : undefined)
    : undefined
  return new Error(typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? `${summary} (HTTP ${status})`
    : summary)
}
