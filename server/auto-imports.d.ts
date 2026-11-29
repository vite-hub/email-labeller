export {}
declare global {
  const backfill: typeof import('./lib/admin').backfill
  const backfillInput: typeof import('./lib/inputs').backfillInput
  const checkServiceToken: typeof import('vite-hub/env').checkServiceToken
  const cleanup: typeof import('./lib/cleanup').cleanup
  const defineEventHandler: typeof import('nitro/h3').defineEventHandler
  const gmailChannelStatus: typeof import('vite-hub/channels/adapters').gmailChannelStatus
  const labels: typeof import('./lib/admin').labels
  const labelsInput: typeof import('./lib/inputs').labelsInput
  const preview: typeof import('./lib/admin').preview
  const previewInput: typeof import('./lib/inputs').previewInput
  const readValidatedBody: typeof import('nitro/h3').readValidatedBody
  const requireServiceToken: typeof import('vite-hub/env').requireServiceToken
  const sync: typeof import('./lib/admin').sync
}