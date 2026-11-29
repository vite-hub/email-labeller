import { defineSchedule } from 'vite-hub/schedule'
import { pollGmailChannel } from 'vite-hub/channels/adapters'
import labeller from '../agents/labeller'
import { withSafeFailure } from '../lib/failures'

export default defineSchedule({
  cron: '*/5 * * * *',
  async handler() {
    await withSafeFailure('gmail', () => pollGmailChannel(labeller.channels.gmail))
  },
})
