import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildAuditReport } from "./audit";
import {
  agentHandle, auditWorktree, defaultEnv, fetchAgents, fetchHerdrState,
  loadChiefStaffConfig, normalizePath, parseWorktreePorcelain, resolvePrimaryRepo, safeJson,
  type MergedPrEntry, type StaffEnv,
} from "./shared";

export interface CleanOptions {
  handles?: string[]; worktrees?: string[]; idle?: string; targetRef?: string; configPath?: string;
  deleteBranch?: boolean; dryRun?: boolean;
  skipTidy?: boolean; skipTrust?: boolean; skipGh?: boolean; skipFetch?: boolean;
}
export interface CleanReport {
  dry_run: boolean;
  closed_handles: string[];
  removed_worktrees: string[];
  deleted_branches: string[];
  retained_branches: Array<{ branch: string; worktree: string; reason: string }>;
  pruned_trust_paths: string[];
  skipped: Array<{ target: string; kind: "handle" | "worktree" | "branch" | "trust"; reason: string }>;
  warnings: string[];
}

export function pruneTrustedWorkspaces(settingsPath: string, removedPaths: string[], dryRun: boolean): string[] {
  if (!removedPaths.length || !existsSync(settingsPath)) return [];
  const parsed = safeJson<Record<string, unknown>>(readFileSync(settingsPath, "utf8"));
  if (!parsed || !Array.isArray(parsed.trustedWorkspaces)) return [];
  const targets = new Set(removedPaths.map((p) => resolve(p)));
  const pruned: string[] = [];
  const next = parsed.trustedWorkspaces.filter((entry) => {
    if (typeof entry !== "string") return true;
    const match = targets.has(resolve(entry));
    if (match) pruned.push(entry);
    return !match;
  });
  if (pruned.length && !dryRun) {
    parsed.trustedWorkspaces = next;
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  return pruned;
}

export function runCleanup(env: StaffEnv, options: CleanOptions): CleanReport {
  const dryRun = Boolean(options.dryRun);
  const report: CleanReport = {
    dry_run: dryRun, closed_handles: [], removed_worktrees: [],
    deleted_branches: [], retained_branches: [], pruned_trust_paths: [], skipped: [], warnings: [],
  };
  const cfg = loadChiefStaffConfig(options.configPath ?? env.configPath, report.warnings);
  const idle = options.idle ?? cfg.idle;
  const targetRef = options.targetRef ?? cfg.target_ref;
  const keepBranches = new Set(cfg.keep_branches);
  const skip = (target: string, kind: "handle" | "worktree", reason: string) => report.skipped.push({ target, kind, reason });

  const initial = buildAuditReport(env, { idle, targetRef, configPath: options.configPath, skipGh: options.skipGh, skipFetch: options.skipFetch });
  report.warnings.push(...initial.warnings);

  const approvedHandles: string[] = [];
  const approvedPaneIds = new Set<string>();
  const tidyTargets: string[] = [];
  for (const h of options.handles ?? []) {
    const exact = initial.agents.filter((a) => a.handle === h || (a.tidy_handle !== null && a.tidy_handle === h));
    const matches = exact.length > 0
      ? exact
      : initial.agents.filter((a) => h.startsWith(`${a.source}:`) && a.handle.startsWith(h));
    if (matches.length === 0) { skip(h, "handle", "agent handle not found in live inventory"); continue; }
    if (matches.length > 1) {
      skip(h, "handle", `ambiguous handle '${h}' matches ${matches.length} live agents: ${matches.map((m) => m.handle).join(", ")}`);
      continue;
    }
    const match = matches[0]!;
    if (match.eligibility.protected) { skip(h, "handle", `protected: ${match.eligibility.blockers.join("; ")}`); continue; }
    if (!match.eligibility.candidate_close) { skip(h, "handle", match.eligibility.blockers.join("; ") || "not eligible for tidy closure"); continue; }
    approvedHandles.push(match.handle);
    if (match.pane_id) approvedPaneIds.add(match.pane_id);
    tidyTargets.push(match.tidy_handle ?? match.handle);
  }
  const approvedFullHandles = new Set(approvedHandles);

  if (approvedHandles.length && !options.skipTidy) {
    if (dryRun) {
      report.closed_handles.push(...approvedHandles);
    } else {
      const tidy = env.run(["moshi-hook", "chief", "tidy", "--idle", idle, "--confirm", ...tidyTargets]);
      if (tidy.exitCode === 0) report.closed_handles.push(...approvedHandles);
      else for (const h of approvedHandles) skip(h, "handle", `moshi-hook chief tidy --confirm exited ${tidy.exitCode}: ${tidy.stderr.trim() || tidy.stdout.trim()}`);
    }
  }

  const requestedWorktrees = options.worktrees ?? [];
  if (!requestedWorktrees.length) return report;

  const postHerdr = fetchHerdrState(env, report.warnings);
  const postAgents = fetchAgents(env, report.warnings);
  const chiefPaneIds = new Set(postAgents.filter((a) => a.chief && a.paneId).map((a) => a.paneId!));
  const handleByPaneId = new Map(postAgents.filter((a) => a.paneId).map((a) => [a.paneId!, agentHandle(a.source, a.sessionId)]));
  const mergedPrCache = new Map<string, MergedPrEntry[] | null>();

  for (const rawPath of requestedWorktrees) {
    const wtPath = resolve(rawPath);
    if (!existsSync(wtPath)) { skip(wtPath, "worktree", "checkout directory does not exist"); continue; }
    const primaryRepo = resolvePrimaryRepo(wtPath, env);
    if (!primaryRepo) { skip(wtPath, "worktree", "could not resolve primary git repository"); continue; }
    if (!options.skipFetch) {
      const f = env.run(["git", "-C", primaryRepo, "fetch", "origin", "--prune"]);
      if (f.exitCode !== 0) report.warnings.push(`git fetch origin failed for ${primaryRepo} (exit ${f.exitCode})`);
    }
    const listRes = env.run(["git", "-C", primaryRepo, "worktree", "list", "--porcelain"]);
    if (listRes.exitCode !== 0) { skip(wtPath, "worktree", "git worktree list --porcelain failed"); continue; }

    const parsed = parseWorktreePorcelain(listRes.stdout);
    const normTarget = normalizePath(wtPath);
    if (parsed[0] && normalizePath(parsed[0].path) === normTarget) { skip(wtPath, "worktree", "refusing to remove primary repository checkout"); continue; }
    const entry = parsed.slice(1).find((e) => normalizePath(e.path) === normTarget);
    if (!entry) { skip(wtPath, "worktree", "path is not a registered linked worktree"); continue; }

    const audited = auditWorktree(primaryRepo, entry, postHerdr.panes, handleByPaneId, targetRef, env, {
      skipGh: options.skipGh, mergedPrCache, chiefPaneIds, keepBranches,
    });
    if (audited.eligibility.protected && entry.branch && keepBranches.has(entry.branch)) {
      skip(entry.path, "worktree", `pinned branch: ${entry.branch}`);
      continue;
    }
    if (audited.dirty) { skip(entry.path, "worktree", `dirty worktree (${audited.status_entries.length} uncommitted change(s))`); continue; }

    const remaining = audited.occupants.filter((o) =>
      !dryRun || (!approvedPaneIds.has(o.pane_id) && (!o.handle || !approvedFullHandles.has(o.handle))),
    );
    if (remaining.length) { skip(entry.path, "worktree", `still occupied by pane(s): ${remaining.map((o) => o.pane_id).join(", ")}`); continue; }

    if (audited.reachability.status !== "reachable" && audited.reachability.status !== "merged_pr") {
      skip(entry.path, "worktree", audited.reachability.reason ?? `HEAD not verified reachable from ${targetRef} (${audited.reachability.status})`);
      continue;
    }

    if (!dryRun) {
      const rm = env.run(["git", "-C", primaryRepo, "worktree", "remove", entry.path]); // never --force
      if (rm.exitCode !== 0) { skip(entry.path, "worktree", `git worktree remove failed (exit ${rm.exitCode}): ${rm.stderr.trim()}`); continue; }
    }
    report.removed_worktrees.push(entry.path);

    if (options.deleteBranch && entry.branch) {
      if (dryRun) {
        report.deleted_branches.push(entry.branch);
      } else {
        const br = env.run(["git", "-C", primaryRepo, "branch", "-d", entry.branch]); // never -D
        if (br.exitCode === 0) report.deleted_branches.push(entry.branch);
        else report.retained_branches.push({ branch: entry.branch, worktree: entry.path, reason: br.stderr.trim() || `git branch -d exited ${br.exitCode}` });
      }
    } else if (entry.branch) {
      report.retained_branches.push({ branch: entry.branch, worktree: entry.path, reason: options.deleteBranch ? "no branch" : "--delete-branch not specified" });
    }
  }

  // Harness-agnostic: prune AGY trustedWorkspaces only when settings.json exists.
  if (!options.skipTrust && report.removed_worktrees.length && env.agySettingsPath && existsSync(env.agySettingsPath)) {
    report.pruned_trust_paths.push(...pruneTrustedWorkspaces(env.agySettingsPath, report.removed_worktrees, dryRun));
  }
  return report;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        handle: { type: "string", multiple: true, default: [] },
        worktree: { type: "string", multiple: true, default: [] },
        idle: { type: "string" },
        target: { type: "string" },
        config: { type: "string" },
        "delete-branch": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "skip-tidy": { type: "boolean", default: false },
        "skip-trust": { type: "boolean", default: false },
        "skip-gh": { type: "boolean", default: false },
        "skip-fetch": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("Usage: mise x bun -- bun --no-env-file clean.ts [--handle <h>...] [--worktree <path>...] [--idle 30m] [--target origin/main] [--config <path>] [--delete-branch] [--dry-run] [--skip-tidy] [--skip-trust] [--skip-gh] [--skip-fetch]");
      process.exit(0);
    }
    console.log(JSON.stringify(runCleanup(defaultEnv(), {
      handles: values.handle, worktrees: values.worktree, idle: values.idle, targetRef: values.target,
      configPath: values.config, deleteBranch: values["delete-branch"], dryRun: values["dry-run"],
      skipTidy: values["skip-tidy"], skipTrust: values["skip-trust"], skipGh: values["skip-gh"], skipFetch: values["skip-fetch"],
    }), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
