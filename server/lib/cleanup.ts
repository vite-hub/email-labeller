import { defineAgent } from 'vite-hub/agent'
import { cleanupLabeller } from 'vite-hub/presets/labeller'
import labeller from '../agents/labeller'
import { cleanupCompleted, sendMailEvent } from './events'
import { gmailClient } from './gmail'
import { settings } from './settings'

export async function cleanup() {
  const confirmed: number[] = []
  const agent = defineAgent({
    extends: labeller,
    options: {
      async client(request: Parameters<typeof gmailClient>[0]) {
        if (request.method === 'GET' && request.path === 'messages') confirmed.push(0)
        const ruleIndex = confirmed.length - 1
        const response = await gmailClient(request)
        if (request.method === 'POST' && request.path.endsWith('/trash')) {
          confirmed[ruleIndex] = (confirmed[ruleIndex] ?? 0) + 1
        }
        return response
      },
    },
  })
  const result = await cleanupLabeller(agent, { apply: settings.LABELLER_CLEANUP_ENABLED })
  const completed = cleanupCompleted(result, confirmed)
  if (completed) await sendMailEvent(completed)
  return result
}
