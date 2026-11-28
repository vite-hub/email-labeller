import { defineWebhook } from 'vite-hub/webhooks'

/** ViteHub sends a failed Agent Invocation or Schedule run here by itself. Off while the two variables are unset. */
export default defineWebhook({
  url: 'LABELLER_ALERTS_WEBHOOK_URL',
  secret: 'LABELLER_ALERTS_WEBHOOK_SECRET',
  events: ['invocation.failed', 'schedule.failed'],
  // Trailing: a failure restarts the wait, so a longer window would never end while the 5-minute poll keeps failing.
  debounce: '1 minute',
})
