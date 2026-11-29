import { defineSchedule } from 'vite-hub/schedule'
import { pollGmailChannel } from 'vite-hub/channels/adapters'
import { gmailChannel } from '../agents/labeller'
import { scheduleFailure } from '../lib/schedule-errors'

export default defineSchedule({
  cron: '*/5 * * * *',
  async handler() {
    try {
      await pollGmailChannel(gmailChannel)
    }
    catch (error) {
      throw scheduleFailure('Gmail poll failed', error)
    }
  },
})
