# staff-skills

Agent-agnostic Chief of Staff skills designed for Moshi Chief to audit and safely clean up idle Moshi/Herdr agent sessions, orphan panes, and merged linked Git worktrees, launch model-pinned Antigravity workers, and diff live model catalogs. Compatible with `npx skills` and works across harnesses including `agy`, `omp`, and `copilot`.

## Install

Recommended (project-scoped inside Moshi Chief):

```sh
cd ~/.moshi/chief && npx skills add holocosm/staff-skills -p -s '*' -y
```

Or general install:

```sh
npx skills add holocosm/staff-skills
```

Repo-level tests live in `tests/`, while `staff-launch` and `staff-models` include co-located `*.test.ts` unit tests beside their scripts.

## Skills

- **`staff-cleanup`** (`skills/staff-cleanup/`) — Audit live agent sessions, history sizes, idle shell panes, and linked Git worktrees (`audit.ts`), then safely close approved handles and remove verified merged worktrees (`clean.ts`).
- **`staff-launch`** (`skills/staff-launch/`) — Launch an Antigravity (`agy`) worker pinned to an explicit model ID via `agy --model <id>` in a Herdr workspace/tab/pane (optionally in a dedicated git worktree with `--worktree` or coupled repos via `--add-dir`), enforcing `trust_roots` and bounded fail-closed HTTP 409 retries when handing off through `moshi-hook chief launch --resume` (`launch.ts`). Includes briefing and model-tier guidance in `references/briefing.md`.
- **`staff-models`** (`skills/staff-models/`) — Deterministically diff live `agy models` output against `references/models-snapshot.json` (`diff-models.ts`) so tier docs can be reviewed on demand without automatic mutation.
- **`staff-setup`** (`skills/staff-setup/`) — Verify required host tools (`mise`, `bun`, `moshi-hook`, `herdr`, `git`) and optional tools (`gh`, `tmux`), initialize `~/.moshi/chief/chief-staff.json`, and run a guided interactive wizard to inspect, edit, or safely import config rules (`setup.ts`).

## Runtime & Dependencies

- **Zero third-party npm dependencies:** scripts use only Bun and Node.js stdlib builtins (`node:fs`, `node:path`, `node:util`).
- **Centralized runtime:** `bun` is pinned in [`mise.toml`](mise.toml).

```sh
mise install
```

## Optional Configuration

`staff-cleanup`, `staff-launch` (`trust_roots`), and `staff-setup` read `$HOME/.moshi/chief/chief-staff.json` when present (override with `--config <path>`):

```json
{
  "idle": "30m",
  "target_ref": "origin/main",
  "keep_handles": [],
  "keep_projects": [],
  "keep_branches": [],
  "rotate_mb": { "agy": 25, "omp": 20 },
  "agy_history": { "older_than": "7d", "keep_recent": 20 },
  "trust_roots": ["~/.herdr/worktrees"]
}
```

Initialize it without overwriting existing exclusions:

```sh
mise x bun -- bun --no-env-file skills/staff-setup/scripts/setup.ts --dry-run
mise x bun -- bun --no-env-file skills/staff-setup/scripts/setup.ts
```

## Common Flags

`skills/staff-cleanup/scripts/audit.ts`:

- `--dry-run` — Skill-level read-only mode (run `audit.ts` only; never compact or mutate).
- `--full` — Emit the complete diagnostic `AuditReport` instead of the terse production buckets.
- `--pretty` — Pretty-print JSON output.
- `--idle <duration>` — Override idle threshold (default `30m`).
- `--target <ref>` — Override merge reachability target (default `origin/main`).
- `--config <path>` — Override config file path.
- `--repo <path>` — Include an explicit repository root (repeatable).
- `--skip-fetch` / `--skip-gh` / `--skip-agy-history` — Skip `git fetch`, `gh pr list`, or read-only `agy conversations clean --dry-run` checks.

`skills/staff-cleanup/scripts/clean.ts`:

- `--dry-run` — Validate safety gates and report what would be closed or removed without mutating anything.
- `--handle <handle>` / `--worktree <path>` — Approve specific handles or linked worktrees (repeatable).
- `--delete-branch` — Delete merged local branches with `git branch -d` (never `-D` except verified `merged_pr`).
- `--clean-agy-history` — Opt-in cleanup of saved AGY conversations via `agy conversations clean` (never executed unless explicitly passed; enforces `keep_recent >= max(configured, live agy agents + 5)` and non-empty `older_than`).
- `--agy-older-than <dur>` / `--agy-keep-recent <n>` — Optional overrides for `--clean-agy-history`.
- `--skip-tidy` / `--skip-trust` / `--skip-gh` / `--skip-fetch` — Skip individual steps.

`skills/staff-launch/scripts/launch.ts`:

- `--dir <path>` (required) — Target project/repo directory.
- `--add-dir <path>` — Additional directory passed to `agy --add-dir` (repeatable; deduplicated and checked against `trust_roots` when `--trust` is set).
- `--model <id>` (required) — Model ID validated against live `agy models`.
- `--task <text>` (required) — Initial prompt handed off via `moshi-hook chief launch --resume`.
- `--worktree <branch>` — Create a git worktree at `~/.herdr/worktrees/<repo>/<sanitized-branch>` in its own Herdr workspace.
- `--new-workspace` — Always create a new Herdr workspace even when one matches `--dir`.
- `--trust` — Allow Moshi trust-prompt handoff strictly inside `trust_roots` (default `["~/.herdr/worktrees"]`; explicit `[]` fails closed).
- `--focus` — Focus the created tab/workspace (default: `--no-focus`).
- `--dry-run` — Validate inputs, model, and `trust_roots`, then print the exact JSON plan without mutating state.
- `--mux <name>` / `--timeout-ms <ms>` / `--pretty` — Override multiplexer prefix, readiness/retry timeout (default `45000`), or indent JSON.

`skills/staff-models/scripts/diff-models.ts`:

- `--snapshot <path>` — Override `skills/staff-models/references/models-snapshot.json`.
- `--dry-run` — Explicit read-only preview flag (the script never modifies files).
- `--pretty` — Pretty-print JSON output.

`skills/staff-setup/scripts/setup.ts`:

- `--dry-run` — Check tools or preview `--update`/`--set` diffs without writing to disk.
- `--show` — Emit the current config JSON and human-friendly summary lines.
- `--update '<json-patch>'` — Validate strictly and atomically apply a JSON patch (returns `config` and `diff`).
- `--set key=value` — Repeatable key/value update flag (supports `rotate_mb.agy`, `rotate_mb.omp`, `agy_history.*`, and comma-separated arrays including `trust_roots`).
- `--merge` — Union and deduplicate array fields instead of replacing them during `--update`/`--set`.
- `--config <path>` — Override config file path.

## Running Tests

```sh
mise x bun -- bun test
```

## License

[MIT](LICENSE)
