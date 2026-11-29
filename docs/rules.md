# Labels, rules, and cleanup

[Back to README](../README.md)

All labels, rules, and cleanup schedules live in [`labeller.config.ts`](../labeller.config.ts). Safety switches (`LABELLER_DRY_RUN`, `LABELLER_TRASH_ENABLED`, `LABELLER_CLEANUP_ENABLED`) are in [README.md](../README.md#labels-and-rules).

## Labels

Define managed labels under `labels`. `Parent/Child` names nest in Gmail.

- **Descriptions.** Jev chooses only among labels that have a `description`, or none. Leave `description` off labels that only rules should apply.
- **Colors.** Optional `color: { textColor, backgroundColor }`. Colors must come from [Gmail's label palette](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels).

### Syncing labels

The Gmail Channel creates missing labels with their configured settings. To create or update labels with their colors ahead of time, run `pnpm labels:sync` or `pnpm vitehub labeller labels`.

- Both print what they would create or update. Add `--apply` to make the changes.
- `pnpm labels:sync` calls the authenticated `/api/labels` endpoint. Set `LABELLER_URL` to target your own Worker or local preview.
- Add `--hide-unmanaged` to hide every user label not in the config from the sidebar, without removing it from any message.

## Rules

Rules run in order and the first match wins. A matching rule skips Jev. Every field you set on a rule must match, and a list matches when any item does.

### Match fields

| Field | Matches |
| --- | --- |
| `from`, `to`, `subject`, `body`, `listId` | Case-insensitive substring, or a bounded regex `"/pattern/flags"`. |
| `hasLabel` | Gmail label IDs, including system IDs such as `CATEGORY_PROMOTIONS`. |
| `header` | Object keyed by header name, using the same text or regex matching. |
| `not` | A nested match object that must fail. |

For regular expressions written as `"/pattern/flags"`, the preset accepts only literal escapes, alternation, anchors, dots, and the `i`, `m`, `s`, `u` flags; it rejects groups and repetition.

### Actions

A rule can set `label`, `archive`, `read`, `star`, and `trash`.

- Rules with `trash: true` move mail to Trash only when `LABELLER_TRASH_ENABLED=true`. Otherwise they still apply their label.
- A rule with no actions leaves the message alone and skips Jev.

## Jev

When no rule matches, Jev chooses among labels with a `description`, or none. Jev never archives or trashes.

| Setting | Default | Range | What it controls |
| --- | --- | --- | --- |
| `LABELLER_MIN_CONFIDENCE` | `0.6` | `0` to `1` | Minimum answer confidence required before applying Jev's label. |
| `LABELLER_BODY_LIMIT` | `1000` | `1` to `10000` | Maximum characters of plain-text body sent to Jev, alongside headers and current labels. |

Both settings are validated in [`server/lib/settings.ts`](../server/lib/settings.ts). To pick TypeSafe directly, Vercel AI Gateway, or Cloudflare AI Gateway, see [Jev gateway](./deploy.md#jev-gateway).

## Cleanup

Define cleanup rules under `cleanup` with `label` and `olderThan` in days. The cleanup schedule in [`server/schedules/cleanup.ts`](../server/schedules/cleanup.ts) runs daily at 04:00 UTC when `LABELLER_CLEANUP_ENABLED=true` and `LABELLER_DRY_RUN=false`.

Both scheduled and manual cleanup require `LABELLER_TRASH_ENABLED=true` to move mail to Trash. Manual cleanup previews matches if cleanup or Trash is disabled, or if dry-run is on. When enabled to move mail, cleanup keeps starred mail and trashes up to 500 messages per rule per run. Older matches go on the next run.
