import * as v from 'valibot'

export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return preview(await readValidatedBody(event, body => v.parse(previewInput, body ?? {})))
})
