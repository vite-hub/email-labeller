import { defineEventHandler, readValidatedBody } from 'nitro/h3'
import * as v from 'valibot'
import { requireServiceToken } from 'vite-hub/env'
import { preview } from '../lib/admin'
import { previewInput } from '../lib/inputs'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return preview(await readValidatedBody(event, body => v.parse(previewInput, body ?? {})))
})
