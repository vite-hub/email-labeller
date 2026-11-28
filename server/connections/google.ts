import { defineConnection } from 'vite-hub/connections'
import { google } from 'vite-hub/connections/google'
import { useServerEnv } from 'vite-hub/env'

/**
 * The mailbox the labeller works on. Connect it once from the Console (Connections → google → Connect) or with
 * `vitehub connections connect google`. ViteHub keeps the grant encrypted in the Database, refreshes it, and records
 * every Gmail write in the Connection's activity.
 */
export default defineConnection({
  provider: google({
    clientId: () => useServerEnv().google.clientId,
    clientSecret: () => useServerEnv().google.clientSecret.unseal(),
  }),
  // Read mail, change labels, and move mail to the trash. Not enough to delete it for good or send it.
  scopes: ['https://www.googleapis.com/auth/gmail.modify'],
  access: {
    // The Gmail Channel calls Gmail through `fetch` (server/lib/gmail.ts). A write by `fetch` must be named.
    server: { read: true, write: ['fetch'] },
  },
})
