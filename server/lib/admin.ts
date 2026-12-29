import { gmailClient, pollGmailChannel, syncGmailChannel } from 'vite-hub/agent/channels'
import { gmail } from 'vite-hub/channels/adapters'
import config from '../../labeller.config'
import labeller from '../agents/labeller'
import type { BackfillInput, LabelsInput, PreviewInput } from './inputs'
import { replay } from './replay'

// The admin actions behind the Operations (server/operations.ts) and the bearer routes in server/api/.

/** Shows the label each message would get, without changing Gmail. */
export const preview = (input: PreviewInput) => replay({ ...input, preview: true })

/** Labels past mail. While `LABELLER_DRY_RUN` is on, it only previews. */
export const backfill = (input: BackfillInput) => replay(input)

/** Reads new mail now instead of waiting for the next push or poll. */
export async function sync() {
  await pollGmailChannel(labeller.channels.gmail)
  return { synced: true }
}

/** Plans the Gmail labels from `labeller.config.ts`, and creates or updates them with `apply`. */
export async function labels({ apply, hideUnmanaged }: LabelsInput) {
  const client = await gmailClient(labeller.channels.gmail)
  return await syncGmailChannel(gmail({ labels: config.labels, hideUnmanagedLabels: hideUnmanaged, client }), { apply })
}
