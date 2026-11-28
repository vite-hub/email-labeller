import { cleanupLabeller } from 'vite-hub/presets/labeller'
import labeller from '../agents/labeller'
import { cleanupCompleted, sendMailEvent } from './events'
import { settings } from './settings'

export async function cleanup() {
  const result = await cleanupLabeller(labeller, { apply: settings.LABELLER_CLEANUP_ENABLED })
  const completed = cleanupCompleted(result)
  if (completed) await sendMailEvent(completed)
  return result
}
