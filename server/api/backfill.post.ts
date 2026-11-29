import * as v from 'valibot'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return backfill(await readValidatedBody(event, body => v.parse(backfillInput, body ?? {})))
})
