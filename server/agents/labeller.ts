import { defineAgent } from 'vite-hub/agent'
import { cloudflare, typesafe, vercel } from 'vite-hub/gateways'
import { labeller } from 'vite-hub/presets/labeller'
import config from '../../labeller.config'
import { labelEffect, mailLabelled, sendMailEvent } from '../lib/events'
import { safeFailure } from '../lib/failures'
import { gmailClient } from '../lib/gmail'
import { settings } from '../lib/settings'

// The AI gateway Jev runs through, from LABELLER_GATEWAY. Each reads its own keys when it sends a request.
const gateways = {
  // TypeSafe directly: TYPESAFE_API_KEY
  typesafe: () => typesafe(),
  // Vercel AI Gateway, as `typesafe-ai/jev`: AI_GATEWAY_API_KEY, or VERCEL_OIDC_TOKEN on Vercel
  vercel: () => vercel(),
  // Cloudflare AI Gateway with a `typesafe` custom provider: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_AI_GATEWAY_ID, TYPESAFE_API_KEY
  cloudflare: () => cloudflare(),
}

const options = {
  ...config,
  bodyLimit: settings.LABELLER_BODY_LIMIT,
  dryRun: settings.LABELLER_DRY_RUN,
  trashEnabled: settings.LABELLER_TRASH_ENABLED,
  minConfidence: settings.LABELLER_MIN_CONFIDENCE,
  maxAttempts: 3,
  // Gmail calls go through the `google` Connection (server/connections/google.ts).
  client: gmailClient,
}

const agent = defineAgent({
  extends: labeller,
  runtime: false,
  messages: { transcripts: false },
  // The `invocation.failed` alert (server/webhooks/alerts.ts) carries the error that the journal stores, and Jev's and
  // Gmail's error messages can quote the message. So this journal keeps only the error's code and HTTP status. It is in
  // the app's Database, like the Webhooks deliveries.
  invocations: {
    store: 'database',
    configuration: 'content',
    // What ViteHub's default journal keeps, so the Console shows the same.
    metadataContent: ['channel.effect.content', 'input.data', 'input.messages', 'input.prompt', 'input.trigger.message',
      'message.content', 'page.change.content', 'result.output', 'result.text', 'tool.input', 'tool.output',
      'vitehub.activity.progress', 'vitehub.session.title'],
    redactError: safeFailure,
  },
  options,
  driver: { gateway: gateways[settings.LABELLER_GATEWAY]() },
  hooks: {
    // Runs after the preset's hook has labelled the message, on the poll and on backfills (server/lib/replay.ts).
    async 'agent:finish'({ message, result, input }) {
      if (message?.channel !== 'gmail' || input.dryRun || settings.LABELLER_DRY_RUN) return
      const data = message.data as { id: string, threadId: string }
      const effect = labelEffect(result, options)
      if (effect) await sendMailEvent(mailLabelled(data, effect))
    },
  },
})

export default agent

// The preset defines the Channel; its type leaves `channels` optional.
const channel = agent.channels?.gmail
if (!channel) throw new TypeError('The labeller preset defines no Gmail Channel.')
/** The poll Schedule, `/api/sync`, and `/api/health` read this Channel. */
export const gmailChannel = channel
