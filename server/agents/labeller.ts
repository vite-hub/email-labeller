import { defineAgent } from 'vite-hub/agent'
import { cloudflare, typesafe, vercel } from 'vite-hub/gateways'
import { labeller } from 'vite-hub/presets/labeller'
import config from '../../labeller.config'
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

const agent = defineAgent({
  extends: labeller,
  runtime: false,
  messages: { transcripts: false },
  options: {
    ...config,
    bodyLimit: settings.LABELLER_BODY_LIMIT,
    dryRun: settings.LABELLER_DRY_RUN,
    trashEnabled: settings.LABELLER_TRASH_ENABLED,
    minConfidence: settings.LABELLER_MIN_CONFIDENCE,
    maxAttempts: 3,
    // Gmail calls go through the `google` Connection (server/connections/google.ts).
    client: gmailClient,
  },
  driver: { gateway: gateways[settings.LABELLER_GATEWAY]() },
})

export default agent

// The preset defines the Channel; its type leaves `channels` optional.
const channel = agent.channels?.gmail
if (!channel) throw new TypeError('The labeller preset defines no Gmail Channel.')
/** The poll Schedule, `/api/sync`, and `/api/health` read this Channel. */
export const gmailChannel = channel
