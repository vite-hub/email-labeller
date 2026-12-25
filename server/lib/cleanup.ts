import { cleanupLabeller } from 'vite-hub/presets/labeller'
import labeller from '../agents/labeller'
import { cleanupCompleted, sendMailEvent } from './events'
import { recordTrashed } from './gmail'
import { settings } from './settings'

export async function cleanup() {
  // The result lists every match, also those Gmail no longer had. `trashed` holds the ones in the Trash requests Gmail accepted.
  const { result, trashed } = await recordTrashed(() => cleanupLabeller(labeller, { apply: settings.LABELLER_CLEANUP_ENABLED }))
  const completed = cleanupCompleted(result, trashed)
  if (completed) await sendMailEvent(completed)
  return result
}
