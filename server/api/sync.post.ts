import { defineEventHandler } from 'nitro/h3'
import { requireServiceToken } from 'vite-hub/env'
import { sync } from '../lib/admin'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return sync()
})
