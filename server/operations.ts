import * as v from 'valibot'
import { defineOperation } from 'vite-hub/operations'
import { backfillInput, labelsInput, previewInput } from './lib/inputs.ts'

// The vitehub CLI loads this file in Node to build its commands, so it imports only the inputs here and loads the
// actions, which need the server runtime, when an Operation runs.
const admin = () => import('./lib/admin')

/**
 * The labeller's admin actions as Operations: each one is a Console action, a `vitehub labeller <command>` CLI command
 * (`--url https://labeller.example.com` for a deployed app), an MCP tool, and an Agent tool. vite.config.ts contributes
 * them. ViteHub's own `channels.status` and `channels.replay` cover health and plain replays.
 */
export const labellerOperations = [
  defineOperation({
    name: 'labeller.preview',
    description: 'Show the label that rules or Jev would give each message, with Jev\'s probability, without changing Gmail.',
    section: 'labeller',
    kind: 'read',
    input: previewInput,
    cli: { positional: ['query'] },
    run: async input => (await admin()).preview(input),
  }),
  defineOperation({
    name: 'labeller.backfill',
    description: 'Label past mail from a Gmail search or message IDs. Only previews while LABELLER_DRY_RUN is on.',
    section: 'labeller',
    kind: 'write',
    input: backfillInput,
    run: async input => (await admin()).backfill(input),
  }),
  defineOperation({
    name: 'labeller.sync',
    description: 'Read new mail now instead of waiting for the next push or poll.',
    section: 'labeller',
    kind: 'write',
    input: v.object({}),
    run: async () => (await admin()).sync(),
  }),
  defineOperation({
    name: 'labeller.labels',
    description: 'Plan the Gmail labels from labeller.config.ts. With apply, create and update them.',
    section: 'labeller',
    kind: 'write',
    input: labelsInput,
    readOnlyWhen: input => !input.apply,
    run: async input => (await admin()).labels(input),
  }),
  defineOperation({
    name: 'labeller.cleanup',
    description: 'Run the cleanup rules now. While LABELLER_CLEANUP_ENABLED is off, it lists the mail they would trash.',
    section: 'labeller',
    kind: 'destructive',
    input: v.object({}),
    run: async () => ({ cleanup: await (await import('./lib/cleanup')).cleanup() }),
  }),
]
