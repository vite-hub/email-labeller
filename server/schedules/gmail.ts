import { defineSchedule } from 'vite-hub/schedule'
import { pollGmailChannel } from 'vite-hub/agent/channels'
import labeller from '../agents/labeller'
import { withSafeFailure } from '../lib/failures'

export default defineSchedule({
  cron: '*/5 * * * *',
  async run() {
    await withSafeFailure('gmail', () => pollGmailChannel(labeller.channels.gmail))
  },
})
