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
    mcp: { tool: 'labeller_preview', title: 'Preview mail labels' },
    run: async input => (await admin()).preview(input),
  }),
  defineOperation({
    name: 'labeller.backfill',
    description: 'Label past mail from a Gmail search or message IDs. Only previews while LABELLER_DRY_RUN is on.',
    section: 'labeller',
    kind: 'write',
    input: backfillInput,
    mcp: { tool: 'labeller_backfill', title: 'Backfill mail labels' },
    run: async input => (await admin()).backfill(input),
    report: output => `Processed ${output.processed} messages (${output.failed} failed).`,
  }),
  defineOperation({
    name: 'labeller.sync',
    description: 'Read new mail now instead of waiting for the next push or poll.',
    section: 'labeller',
    kind: 'write',
    input: v.object({}),
    mcp: { tool: 'labeller_sync', title: 'Sync new mail' },
    run: async () => (await admin()).sync(),
    report: () => 'Synced new mail from Gmail.',
  }),
  defineOperation({
    name: 'labeller.labels',
    description: 'Plan the Gmail labels from labeller.config.ts. With apply, create and update them.',
    section: 'labeller',
    kind: 'write',
    input: labelsInput,
    readOnlyWhen: input => !input.apply,
    mcp: { tool: 'labeller_labels', title: 'Sync Gmail labels' },
    run: async input => (await admin()).labels(input),
    report: output => output.applied
      ? `Applied ${output.changes.length} Gmail label ${output.changes.length === 1 ? 'change' : 'changes'}.`
      : `Planned ${output.changes.length} Gmail label ${output.changes.length === 1 ? 'change' : 'changes'}.`,
  }),
  defineOperation({
    name: 'labeller.cleanup',
    description: 'Run the cleanup rules now. While LABELLER_CLEANUP_ENABLED is off, it lists the mail they would trash.',
    section: 'labeller',
    kind: 'destructive',
    input: v.object({}),
    mcp: { tool: 'labeller_cleanup', title: 'Run mail cleanup' },
    run: async () => ({ cleanup: await (await import('./lib/cleanup')).cleanup() }),
    report: ({ cleanup }) => {
      const count = cleanup.rules.reduce((sum, rule) => sum + (cleanup.applied ? rule.trashedIds.length : rule.messageIds.length), 0)
      return cleanup.applied
        ? `Moved ${count} ${count === 1 ? 'message' : 'messages'} to Trash.`
        : `Found ${count} ${count === 1 ? 'message' : 'messages'} matching cleanup rules.`
    },
  }),
]
