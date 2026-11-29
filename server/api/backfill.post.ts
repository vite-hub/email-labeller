import { defineEventHandler, readValidatedBody } from 'nitro/h3'
import * as v from 'valibot'
import { requireServiceToken } from 'vite-hub/env'
import { backfill } from '../lib/admin'
import { backfillInput } from '../lib/inputs'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return backfill(await readValidatedBody(event, body => v.parse(backfillInput, body ?? {})))
})
