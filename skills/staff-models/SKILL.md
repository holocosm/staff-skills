---
name: staff-models
description: Designed for Moshi Chief — deterministically diff live `agy models` against the local model snapshot and, only when drift exists and the user invoked it, review docs and propose updates for explicit confirmation without mutating files automatically.
---

# Staff Models

On-demand re-audit workflow for the static Antigravity model tier table used by [`../staff-launch/references/briefing.md`](../staff-launch/references/briefing.md).

Never mutate `references/models-snapshot.json`, `staff-launch/references/briefing.md`, or `~/.gemini/antigravity-cli/settings.json` automatically.

## Workflow

### 1. Run deterministic diff (no network)

Run from `~/.moshi/chief/.agents/skills/staff-models`:

```zsh
mise x bun -- bun --no-env-file scripts/diff-models.ts --pretty
```

Optional flags:

- `--snapshot <path>` — override `references/models-snapshot.json`.
- `--dry-run` — explicit read-only preview flag (the script never modifies files).
- `--pretty` — indented JSON output.

The JSON output reports:

- `snapshot_path` and `snapshot_date`
- `added` (`{ id, label }[]`) — present in live `agy models` but missing from snapshot
- `removed` (`{ id, label }[]`) — present in snapshot but missing from live `agy models`
- `label_changed` (`{ id, before, after }[]`) — same ID, updated display label
- `unchanged_count` — count of identical entries
- `drift` (`boolean`) — `true` iff any entry was added, removed, or relabeled

### 2. Stop if no drift

If `drift` is `false`, report that the snapshot and `staff-launch/references/briefing.md` match live `agy models` and stop immediately. Do **not** fetch external documentation.

### 3. Evaluate deltas (only when `drift: true` and user invoked this skill)

1. Fetch `https://antigravity.google/docs/models.md` to inspect guidance for added, removed, or changed models.
2. Compare against the current tier mappings in `references/models-snapshot.json` and `../staff-launch/references/briefing.md`:
   - Routine / docs / small fixes
   - Standard implementation / PR
   - Audit / evaluation / deep RCA / multi-file
   - Peak complexity escalation
   - Non-default alternatives
3. Present a concise proposal showing the exact diff (before -> after) for both `references/models-snapshot.json` and `../staff-launch/references/briefing.md`.
4. **Wait for explicit user confirmation** before editing either file.
