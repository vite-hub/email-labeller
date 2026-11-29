import * as v from 'valibot'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return labels(await readValidatedBody(event, body => v.parse(labelsInput, body ?? {})))
})
