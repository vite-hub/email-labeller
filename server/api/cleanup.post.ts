/** Runs `cleanup` rules now. While cleanup is disabled, this previews the messages they would trash. */
export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return { cleanup: await cleanup() }
})
