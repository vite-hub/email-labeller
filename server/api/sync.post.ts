export default defineEventHandler(async (event) => {
  requireServiceToken(event, 'VITEHUB_SECRET')
  return sync()
})
