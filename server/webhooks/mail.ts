import { defineWebhook } from 'vite-hub/webhooks'

/** `mail.labelled` and `cleanup.completed`, one delivery per event. Off while the two variables are unset. */
export default defineWebhook({
  url: 'LABELLER_WEBHOOK_URL',
  secret: 'LABELLER_WEBHOOK_SECRET',
})
