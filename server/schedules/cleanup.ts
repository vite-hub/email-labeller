import { defineSchedule } from 'vite-hub/schedule'
import { cleanup } from '../lib/cleanup'
import { withSafeFailure } from '../lib/failures'
import { settings } from '../lib/settings'

export default defineSchedule({
  cron: '0 4 * * *',
  manual: true,
  async handler() {
    if (!settings.LABELLER_CLEANUP_ENABLED || settings.LABELLER_DRY_RUN) return
    await withSafeFailure('cleanup', async () => {
      await cleanup()
    })
  },
})
