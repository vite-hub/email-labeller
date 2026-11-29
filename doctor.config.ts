import { defineDoctorConfig } from 'vite-doctor/config'
import vitehub from 'vite-hub/doctor'

export default defineDoctorConfig({
  extends: ['typescript/strict', 'vite/strict', 'nitro/strict', 'vitehub/recommended'],
  extensions: [vitehub],
  suppressions: [
    {
      ruleId: 'vitehub/no-internal-imports',
      file: 'server/lib/invocations.ts',
      reason: 'ViteHub 73eeef4 has no public path for defaultAgentInvocationsDatabase, which the journal store needs to pick libSQL or the app Database.',
    },
    {
      ruleId: 'typescript/boundaries/no-inherited-key-lookup',
      file: 'server/agents/labeller.ts',
      reason: 'settings.LABELLER_GATEWAY is a valibot picklist of exactly the keys of `gateways`, so the lookup never reaches an inherited key.',
    },
  ],
})
