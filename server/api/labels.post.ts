import { defineEventHandler, readValidatedBody } from 'nitro/h3'
import * as v from 'valibot'
import { requireServiceToken } from 'vite-hub/env'
import { labels } from '../lib/admin'
import { labelsInput } from '../lib/inputs'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return labels(await readValidatedBody(event, body => v.parse(labelsInput, body ?? {})))
})
