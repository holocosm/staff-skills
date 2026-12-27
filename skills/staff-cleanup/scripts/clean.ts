import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildAuditReport } from "./audit";
import {
  AGY_DURATION_RE, AGY_HISTORY_SAFETY_MARGIN, agentHandle, auditWorktree,
  DEFAULT_AGY_HISTORY_KEEP_RECENT, defaultEnv, fetchAgents, fetchHerdrState,
  isAgyAvailable, loadChiefStaffConfig, normalizePath, parseAgyCleanOutput,
  parseWorktreePorcelain, resolvePrimaryRepo, safeJson,
  type MergedPrEntry, type StaffEnv,
} from "./shared";

export interface AgyHistoryCleanResult {
  dry_run: boolean;
  older_than: string;
  keep_recent: number;
  configured_keep_recent: number;
  live_agy_agents: number;
  safety_floor: number;
  matched_main: number;
  matched_subagents: number;
  reclaim_mb: number;
  executed: boolean;
  reason?: string;
}

export interface CleanOptions {
  handles?: string[]; worktrees?: string[]; idle?: string; targetRef?: string; configPath?: string;
  deleteBranch?: boolean; dryRun?: boolean; useTidy?: boolean;
  skipTidy?: boolean; skipTrust?: boolean; skipGh?: boolean; skipFetch?: boolean;
  cleanAgyHistory?: boolean; agyOlderThan?: string; agyKeepRecent?: number;
}
export interface CleanReport {
  dry_run: boolean;
  closed_handles: string[];
  closed_workspaces: string[];
  removed_worktrees: string[];
  deleted_branches: string[];
  force_deleted_merged_branches: string[];
  retained_branches: Array<{ branch: string; worktree: string; reason: string }>;
  pruned_trust_paths: string[];
  agy_history_cleaned: AgyHistoryCleanResult | null;
  skipped: Array<{ target: string; kind: "handle" | "worktree" | "branch" | "trust" | "workspace" | "agy_history"; reason: string }>;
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
    dry_run: dryRun, closed_handles: [], closed_workspaces: [], removed_worktrees: [],
    deleted_branches: [], force_deleted_merged_branches: [], retained_branches: [],
    pruned_trust_paths: [], agy_history_cleaned: null, skipped: [], warnings: [],
  };
  const cfg = loadChiefStaffConfig(options.configPath ?? env.configPath, report.warnings);
  const idle = options.idle ?? cfg.idle;
  const targetRef = options.targetRef ?? cfg.target_ref;
  const keepBranches = new Set(cfg.keep_branches);
  const skip = (target: string, kind: "handle" | "worktree" | "workspace" | "agy_history", reason: string) => report.skipped.push({ target, kind, reason });

  const initial = buildAuditReport(env, {
    idle, targetRef, configPath: options.configPath,
    skipGh: options.skipGh, skipFetch: options.skipFetch, skipAgyHistory: true,
  });
  report.warnings.push(...initial.warnings);

  const approvedHandles: string[] = [];
  const approvedPaneIds = new Set<string>();
  const approvedWorkspaces = new Set<string>();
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
    if (!match.eligibility.candidate_close) { skip(h, "handle", match.eligibility.blockers.join("; ") || "not eligible for closure"); continue; }
    approvedHandles.push(match.handle);
    if (match.pane_id) approvedPaneIds.add(match.pane_id);
    if (match.workspace_id) approvedWorkspaces.add(match.workspace_id);
    tidyTargets.push(match.tidy_handle ?? match.handle);
  }
  const approvedFullHandles = new Set(approvedHandles);
  const chiefWorkspaceIds = new Set(initial.chief_workspace_ids);

  if (approvedHandles.length && !options.skipTidy) {
    if (dryRun) {
      report.closed_handles.push(...approvedHandles);
    } else if (options.useTidy) {
      const tidy = env.run(["moshi-hook", "chief", "tidy", "--idle", idle, "--confirm", ...tidyTargets]);
      if (tidy.exitCode === 0) report.closed_handles.push(...approvedHandles);
      else for (const h of approvedHandles) skip(h, "handle", `moshi-hook chief tidy --confirm exited ${tidy.exitCode}: ${tidy.stderr.trim() || tidy.stdout.trim()}`);
    } else {
      // Single-confirmation path: re-validate live safety gates and close via herdr pane close (preserves .db/.jsonl on disk).
      const liveCheck = buildAuditReport(env, {
        idle, targetRef, configPath: options.configPath,
        skipGh: options.skipGh, skipFetch: true, skipAgyHistory: true,
      });
      const liveChiefWs = new Set(liveCheck.chief_workspace_ids);
      for (const ws of liveChiefWs) chiefWorkspaceIds.add(ws);
      const liveByHandle = new Map(liveCheck.agents.map((a) => [a.handle, a]));
      for (const h of approvedHandles) {
        const live = liveByHandle.get(h);
        if (!live) { skip(h, "handle", "agent no longer present in live inventory"); continue; }
        if (live.eligibility.protected || !live.eligibility.candidate_close) {
          skip(h, "handle", `live re-check blocked closure: ${live.eligibility.blockers.join("; ") || "no longer eligible"}`);
          continue;
        }
        if (!live.pane_id) { skip(h, "handle", "agent has no live pane_id for herdr pane close"); continue; }
        const closeRes = env.run(["herdr", "pane", "close", live.pane_id]);
        if (closeRes.exitCode === 0) report.closed_handles.push(h);
        else skip(h, "handle", `herdr pane close ${live.pane_id} exited ${closeRes.exitCode}: ${closeRes.stderr.trim() || closeRes.stdout.trim()}`);
      }
      if (report.closed_handles.length && approvedWorkspaces.size) {
        const postCloseHerdr = fetchHerdrState(env, report.warnings);
        for (const wsId of approvedWorkspaces) {
          if (chiefWorkspaceIds.has(wsId)) continue;
          const wsExists = postCloseHerdr.workspaces.some((w) => w.workspace_id === wsId);
          const hasPanes = postCloseHerdr.panes.some((p) => p.workspace_id === wsId);
          if (wsExists && !hasPanes) {
            const wsClose = env.run(["herdr", "workspace", "close", wsId]);
            if (wsClose.exitCode === 0) report.closed_workspaces.push(wsId);
            else skip(wsId, "workspace", `herdr workspace close exited ${wsClose.exitCode}: ${wsClose.stderr.trim() || wsClose.stdout.trim()}`);
          }
        }
      }
    }
  }

  const requestedWorktrees = options.worktrees ?? [];
  if (requestedWorktrees.length) {
    const postHerdr = fetchHerdrState(env, report.warnings);
    const postAgents = fetchAgents(env, report.warnings);
    const chiefPaneIds = new Set(postAgents.filter((a) => a.chief && a.paneId).map((a) => a.paneId!));
    const handleByPaneId = new Map(postAgents.filter((a) => a.paneId).map((a) => [a.paneId!, agentHandle(a.source, a.sessionId, a.paneId)]));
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
          const br = env.run(["git", "-C", primaryRepo, "branch", "-d", entry.branch]);
          if (br.exitCode === 0) {
            report.deleted_branches.push(entry.branch);
          } else if (audited.reachability.status === "merged_pr") {
            // Only allow -D when HEAD matches merged PR headRefOid and mergeCommit is reachable from targetRef.
            const brForce = env.run(["git", "-C", primaryRepo, "branch", "-D", entry.branch]);
            if (brForce.exitCode === 0) {
              report.deleted_branches.push(entry.branch);
              report.force_deleted_merged_branches.push(entry.branch);
            } else {
              report.retained_branches.push({ branch: entry.branch, worktree: entry.path, reason: brForce.stderr.trim() || `git branch -D exited ${brForce.exitCode}` });
            }
          } else {
            report.retained_branches.push({ branch: entry.branch, worktree: entry.path, reason: br.stderr.trim() || `git branch -d exited ${br.exitCode}` });
          }
        }
      } else if (entry.branch) {
        report.retained_branches.push({ branch: entry.branch, worktree: entry.path, reason: options.deleteBranch ? "no branch" : "--delete-branch not specified" });
      }
    }

    // Harness-agnostic: prune AGY trustedWorkspaces only when settings.json exists.
    if (!options.skipTrust && report.removed_worktrees.length && env.agySettingsPath && existsSync(env.agySettingsPath)) {
      report.pruned_trust_paths.push(...pruneTrustedWorkspaces(env.agySettingsPath, report.removed_worktrees, dryRun));
    }
  }

  // Strictly opt-in: never touch AGY conversation history unless --clean-agy-history is explicitly requested.
  if (options.cleanAgyHistory) {
    const rawOlderThan = options.agyOlderThan !== undefined
      ? options.agyOlderThan
      : cfg.agy_history?.older_than;
    if (options.agyOlderThan === undefined && !cfg.agy_history) {
      skip("agy_history", "agy_history", "agy_history is disabled in config; pass --agy-older-than to override");
    } else if (typeof rawOlderThan !== "string" || !rawOlderThan.trim()) {
      skip("agy_history", "agy_history", "non-empty older_than duration is required to protect active sessions");
    } else if (!AGY_DURATION_RE.test(rawOlderThan.trim())) {
      skip("agy_history", "agy_history", `invalid older_than duration '${rawOlderThan.trim()}' (expected e.g. 24h, 7d, 2w)`);
    } else if (
      options.agyKeepRecent !== undefined &&
      (typeof options.agyKeepRecent !== "number" || !Number.isInteger(options.agyKeepRecent) || options.agyKeepRecent < 0)
    ) {
      skip("agy_history", "agy_history", "agy_keep_recent must be a non-negative integer");
    } else if (!isAgyAvailable(env)) {
      skip("agy_history", "agy_history", "agy binary not found");
    } else {
      const olderThan = rawOlderThan.trim();
      const configuredKeepRecent = options.agyKeepRecent ?? cfg.agy_history?.keep_recent ?? DEFAULT_AGY_HISTORY_KEEP_RECENT;
      const liveAgyAgents = initial.agents.filter((a) => {
        const s = a.source.toLowerCase();
        return s === "antigravity" || s === "agy";
      }).length;
      const safetyFloor = liveAgyAgents + AGY_HISTORY_SAFETY_MARGIN;
      const keepRecent = Math.max(configuredKeepRecent, safetyFloor);

      const preview = env.run([
        "agy", "conversations", "clean",
        "--older-than", olderThan,
        "--keep-recent", String(keepRecent),
        "--dry-run",
      ]);
      if (preview.exitCode === 127) {
        skip("agy_history", "agy_history", "agy binary not found");
      } else if (preview.exitCode !== 0) {
        const detail = preview.stderr.trim() || preview.stdout.trim();
        skip("agy_history", "agy_history", `agy conversations clean --dry-run exited ${preview.exitCode}${detail ? `: ${detail}` : ""}`);
      } else {
        const parsed = parseAgyCleanOutput(`${preview.stdout}\n${preview.stderr}`);
        const baseResult: AgyHistoryCleanResult = {
          dry_run: dryRun,
          older_than: olderThan,
          keep_recent: keepRecent,
          configured_keep_recent: configuredKeepRecent,
          live_agy_agents: liveAgyAgents,
          safety_floor: safetyFloor,
          matched_main: parsed?.matched_main ?? 0,
          matched_subagents: parsed?.matched_subagents ?? 0,
          reclaim_mb: parsed?.reclaim_mb ?? 0,
          executed: false,
        };
        if (!parsed) {
          report.agy_history_cleaned = { ...baseResult, reason: "no matching conversations" };
        } else if (dryRun) {
          report.agy_history_cleaned = baseResult;
        } else {
          const execRes = env.run([
            "agy", "conversations", "clean",
            "--older-than", olderThan,
            "--keep-recent", String(keepRecent),
            "--yes",
          ]);
          if (execRes.exitCode !== 0) {
            const detail = execRes.stderr.trim() || execRes.stdout.trim();
            const reason = `agy conversations clean --yes exited ${execRes.exitCode}${detail ? `: ${detail}` : ""}`;
            skip("agy_history", "agy_history", reason);
            report.agy_history_cleaned = { ...baseResult, reason };
          } else {
            const execParsed = parseAgyCleanOutput(`${execRes.stdout}\n${execRes.stderr}`) ?? parsed;
            report.agy_history_cleaned = {
              ...baseResult,
              matched_main: execParsed.matched_main,
              matched_subagents: execParsed.matched_subagents,
              reclaim_mb: execParsed.reclaim_mb,
              executed: true,
            };
          }
        }
      }
    }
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
        "use-tidy": { type: "boolean", default: false },
        "skip-tidy": { type: "boolean", default: false },
        "skip-trust": { type: "boolean", default: false },
        "skip-gh": { type: "boolean", default: false },
        "skip-fetch": { type: "boolean", default: false },
        "clean-agy-history": { type: "boolean", default: false },
        "agy-older-than": { type: "string" },
        "agy-keep-recent": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("Usage: mise x bun -- bun --no-env-file clean.ts [--handle <h>...] [--worktree <path>...] [--idle 30m] [--target origin/main] [--config <path>] [--delete-branch] [--dry-run] [--use-tidy] [--skip-tidy] [--skip-trust] [--skip-gh] [--skip-fetch] [--clean-agy-history] [--agy-older-than <dur>] [--agy-keep-recent <n>]");
      process.exit(0);
    }
    let agyKeepRecent: number | undefined;
    if (values["agy-keep-recent"] !== undefined) {
      if (!/^\d+$/.test(values["agy-keep-recent"].trim())) {
        throw new Error("--agy-keep-recent must be a non-negative integer");
      }
      agyKeepRecent = Number.parseInt(values["agy-keep-recent"].trim(), 10);
    }
    console.log(JSON.stringify(runCleanup(defaultEnv(), {
      handles: values.handle, worktrees: values.worktree, idle: values.idle, targetRef: values.target,
      configPath: values.config, deleteBranch: values["delete-branch"], dryRun: values["dry-run"],
      useTidy: values["use-tidy"], skipTidy: values["skip-tidy"], skipTrust: values["skip-trust"], skipGh: values["skip-gh"], skipFetch: values["skip-fetch"],
      cleanAgyHistory: values["clean-agy-history"], agyOlderThan: values["agy-older-than"], agyKeepRecent,
    }), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
