---
name: staff-setup
description: Designed for Moshi Chief — verify required host tools and run a guided wizard to initialize, inspect, edit, or import ~/.moshi/chief/chief-staff.json.
---

Use the bundled `scripts/setup.ts` script (relative to this skill directory) for **all** reads, validations, and updates. Never hand-edit `~/.moshi/chief/chief-staff.json`.

## Interaction rules

- Use the host agent's native interactive question tool when available and safe (for example across `agy`, `omp`, or `copilot`).
- Fall back to a plain numbered Markdown menu when no interactive question tool is available or when PTY notices (such as `moshi-hook` stdin injections) could auto-submit prompts.

## Guided wizard flow

### P1 — Confirm start

Ask the user to confirm they want to run `staff-setup`.

- If **No** → exit immediately without reading or modifying any files.
- If **Yes** → continue to **P2**.

### P2 — Check readiness & config presence

Only proceed here after explicit **P1** confirmation; creating `~/.moshi/chief/chief-staff.json` never happens silently.

Run:

```zsh
mise x bun -- bun --no-env-file scripts/setup.ts
```

- Checks required tools (`mise`, `bun`, `moshi-hook`, `herdr`, `git`) and optional tools (`gh`, `tmux`).
- If `chief-staff.json` already exists (`status: "exists"`), leave it untouched and go to **P3**.
- If missing (`status: "created"`), initialize it with safe defaults and go to **P3**. Do **not** read Chief memory or instructions yet.

(Use `--dry-run` first if the user explicitly asked for a preview; override path with `--config <path>`.)

### P3 — Summary & main menu

Run:

```zsh
mise x bun -- bun --no-env-file scripts/setup.ts --show
```

Show the config file path and the user-friendly summary fields (`idle`, `target_ref`, `keep_handles`, `keep_projects`, `keep_branches`, `rotate_mb.agy`, `rotate_mb.omp`, `agy_history`, `trust_roots`), then present this menu:

1. Leave as is / finish → go to **P5**.
2. Edit → go to **P4.M1**.
3. Import from Chief memory and instructions → go to **P4.M2**.

### P4.M1 — Edit wizard

Walk each config parameter one by one in grill-me style:

1. `idle` (duration string matching `^\d+[smhd]$`, e.g. `30m`, `1h`)
2. `target_ref` (non-empty git ref without whitespace, e.g. `origin/main`)
3. `keep_handles` (string list of protected session handles)
4. `keep_projects` (string list of protected project names)
5. `keep_branches` (string list of protected branch names)
6. `rotate_mb.agy` (positive number in MB)
7. `rotate_mb.omp` (positive number in MB)
8. `agy_history` (`{ "older_than": "7d", "keep_recent": 20 }`, where `older_than` matches `^\d+[smhdw]$` and `keep_recent` is a non-negative integer; or `null`/`false` to disable read-only AGY history auditing)
9. `trust_roots` (array of safe path prefixes allowed for `staff-launch --trust`, defaulting to `["~/.herdr/worktrees"]`; entries must be absolute paths or start with `~/`, rejecting `~`, `~/`, `/`, relative paths, and paths escaping `~`; `[]` fails closed and refuses all `--trust` launches)

Rules for every prompt in **P4.M1**:

- Do **not** add any `(Recommended)` label.
- Always put **`Skip / continue`** as the first option.
- Collect only the values the user chooses to change, validate and apply them via `scripts/setup.ts`:

```zsh
mise x bun -- bun --no-env-file scripts/setup.ts --update '<json-patch>'
```

You can also pass repeatable `--set key=value` flags (e.g. `--set idle=45m --set rotate_mb.agy=30 --set keep_projects=app,api --set agy_history.older_than=24h --set agy_history.keep_recent=15 --set trust_roots=~/.herdr/worktrees,~/Workspace` or `--set agy_history=null`) and `--merge` to union/dedupe array fields instead of replacing them. Once applied (or if all fields were skipped), return to **P3**.

### P4.M2 — Import from Chief memory and instructions

1. Ask for explicit confirmation **before** reading any files, including this privacy/exposure warning:

   > Reading Chief's `MEMORY.md` and `AGENTS.md` brings any information they contain into the model context where it could be exposed. Confirm only if you want to proceed.

2. If **declined** → return to **P3**.
3. If **confirmed** → inspect Chief's `MEMORY.md` and `AGENTS.md` only for rules matching the `chief-staff.json` schema (`idle`, `target_ref`, `keep_handles`, `keep_projects`, `keep_branches`, `rotate_mb`, `agy_history`, `trust_roots`).
4. If no matching candidates are found → tell the user and return to **P3**.
5. If candidates are found → preview the validated diff without writing:

```zsh
mise x bun -- bun --no-env-file scripts/setup.ts --update '<json-patch>' --merge --dry-run
```

Show the proposed changes in a **P3**-like user-friendly summary (before → after values) and ask the user to **Apply** or **Discard**:

- **Apply:** re-run the same `setup.ts --update ... --merge` command without `--dry-run`, report the result, and return to **P3**.
- **Discard:** make no changes and return to **P3**.

### P5 — Optional Chief memory pointer

Keep `scripts/setup.ts` strictly scoped to `chief-staff.json` (never mutate `MEMORY.md` from the script).

1. Check if Chief's `MEMORY.md` exists and whether it already references both `staff-cleanup` and `chief-staff.json` (avoid blindly reading unrelated content). If it already contains both, skip quietly and finish.
2. Otherwise, ask for explicit confirmation (using the native interactive question tool when safe/available, else plain numbered Markdown) showing the **exact lines** that would be appended:

```markdown
## Staff Cleanup
- Run `staff-cleanup` during periodic triage/cleanup to audit and safely tidy idle sessions and merged worktrees.
- Treat `~/.moshi/chief/chief-staff.json` as the single source of truth for cleanup exclusions.
```

3. Only if confirmed, append those exact lines to `MEMORY.md` and finish. If declined, finish without modifying `MEMORY.md`.
