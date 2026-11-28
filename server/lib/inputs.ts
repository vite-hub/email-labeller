import * as v from 'valibot'

// Inputs of the admin actions, shared by the Operations (server/operations.ts) and the bearer routes in server/api/.
// Only valibot here: the vitehub CLI loads this file in Node to build its commands.

export const previewInput = v.object({
  query: v.optional(v.string(), 'in:inbox'),
  max: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50)), 10),
})

export const backfillInput = v.object({
  query: v.optional(v.string(), 'in:inbox'),
  max: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)), 50),
  pageToken: v.optional(v.string()),
  ids: v.optional(v.pipe(v.array(v.string()), v.maxLength(100))),
  relabel: v.optional(v.boolean(), false),
})

export const labelsInput = v.object({
  apply: v.optional(v.boolean(), false),
  hideUnmanaged: v.optional(v.boolean(), false),
})

export type PreviewInput = v.InferOutput<typeof previewInput>
export type BackfillInput = v.InferOutput<typeof backfillInput>
export type LabelsInput = v.InferOutput<typeof labelsInput>
