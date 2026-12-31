# Staff Launch Briefing & Model Guide

Docs-only briefing reference for Chief when delegating work via `staff-launch` (`scripts/launch.ts`). No `--profile` CLI flags exist; choose the explicit model ID with `--model <id>` and apply the matching briefing pattern below.

## 1. Briefing Patterns

### (a) Audit / Evaluation (Read-Only, Anti-Anchoring)

- Keep scope strictly read-only: no code edits, no commits, no PRs, no live mutations, and no secret values printed.
- **Strict anti-anchoring:** provide **only** the goal, scope boundaries, hard constraints, and reference docs/artifacts.
- **Never** include Chief's suspected workloads, files, root causes, or hypotheses — let the worker inspect from first principles so findings stay independent.
- Ask for evidence-backed findings with file/line citations, trade-offs, and a concise report written to `.docs/` (or returned in chat if short).

### (b) Implementation / PR

- **Worktree for concurrent edits:** pass `--worktree <branch>` when another agent may touch the same repo or when working from a shared checkout.
- **Checks:** run scoped checks while iterating (compile + affected unit tests + lint on touched packages), then run the full relevant check suite **once** before push/PR.
- **PR & merge:** open a focused PR; for authorized, reversible PRs with passing checks, enable `--auto --squash` directly (unless `allow_auto_merge: false` or material risk such as breaking changes, destructive deletes, security boundaries, DB/IAM/live cutovers, or CI blockers).
- **Owner-through-verify:** the worker owns the task through commit, push, CI, merge, and applicable deploy/live verification — or stops and reports the exact blocker.

### (c) Selective `--add-dir` (Coupled Multi-Repo Work)

- Pass repeatable `--add-dir <path>` only when a task genuinely spans coupled repositories or directories (for example backend + shared schema repo, or app + infra repo).
- `allowNonWorkspaceAccess: true` in global AGY settings only skips access prompts — it does **not** load another directory's rules.
- `--add-dir <path>` adds the directory to the AGY workspace and loads its `AGENTS.md` / `.agents/` rules cumulatively (so avoid adding unrelated directories that bloat context or inject irrelevant instructions).
- When `--trust` is set, every `--add-dir` path is validated under `trust_roots` from `~/.moshi/chief/chief-staff.json` (rejecting roots themselves and symlink escapes).

## 2. Model Tier Snapshot (2026-12-31)

Matched against live `agy models` on `2026-12-31`:

| Work Tier | Model ID | Label |
| --- | --- | --- |
| Routine / docs / small fixes | `gemini-helium-medium` | Gemini Helium (Medium) |
| Standard implementation / PR | `gemini-helium-high` | Gemini Helium (High) |
| Audit / evaluation / deep RCA / multi-file | `gemini-4-neon-high` | Gemini Neon (High) |
| Peak complexity escalation | `gemini-4-carbon-high` | Gemini Carbon (High) |

### Non-Default Alternatives

- `claude-opus-5-5-{low,medium,high}` and `claude-sonnet-5-5-{low,medium,high}` — available as non-default alternatives when a task specifically benefits from cross-family review or Claude preferences.
- `gemini-pro-orchestrator-neon` (`Orchestrator (Neon)`) and `gemini-pro-orchestrator` (`Orchestrator (Carbon)`) — specialized orchestrator modes; not default worker picks for single-task `staff-launch` delegations.

## 3. Keeping This Table Fresh

The machine-readable snapshot lives in [`../../staff-models/references/models-snapshot.json`](../../staff-models/references/models-snapshot.json). Run the [`staff-models`](../../staff-models/SKILL.md) skill for periodic on-demand re-audits (it diffs live `agy models` first and never mutates files automatically).
