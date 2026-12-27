import { statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  agentHandle, agentHandleAliases, auditAgyHistory, auditWorktree,
  COMPACT_CONTEXT_REMAINING_MAX, defaultEnv,
  fetchAgents, fetchHerdrState, fetchTasks, fetchTidyPreview, hasSessionId,
  isBusyStatus, isFinishedAgentStatus,
  loadChiefStaffConfig, normalizePath, parseWorktreePorcelain, pathContains, resolvePrimaryRepo,
  type AgyHistoryAudit, type AuditedAgent, type AuditedWorktree, type HerdrPane, type HerdrTab, type HerdrWorkspace,
  type HistoryInfo, type MergedPrEntry, type RawAgentItem, type RawTaskItem, type RawTidyCandidate,
  type StaffEnv,
} from "./shared";

export interface TmuxPane { target: string; pid: number | null; command: string; cwd: string; }
export interface ProcessEntry { pid: number; ppid: number; etime: string; cmd: string; }
export interface IdleShellPane {
  pane_id: string; workspace_id: string; tab_id: string;
  cwd: string | null; foreground_cwd: string | null; terminal_title: string | null;
  protected: boolean; candidate_close: boolean; blockers: string[];
}
export interface AuditOptions {
  idle?: string; targetRef?: string; repos?: string[]; configPath?: string;
  skipGh?: boolean; skipFetch?: boolean; skipAgyHistory?: boolean;
}
export interface AuditReport {
  generated_at: string; idle_threshold: string; target_ref: string; warnings: string[];
  chief_workspace_ids: string[]; chief_tab_ids: string[]; chief_pane_ids: string[];
  agents: AuditedAgent[];
  tasks: { open: RawTaskItem[]; ended_count: number };
  tidy_preview: RawTidyCandidate[];
  multiplexers: {
    tmux_running: boolean; tmux_sessions: string[]; tmux_panes: TmuxPane[];
    moshi_hook_processes: ProcessEntry[]; herdr_workspaces: HerdrWorkspace[];
    herdr_tabs: HerdrTab[]; idle_shell_panes: IdleShellPane[];
  };
  worktrees: AuditedWorktree[];
  agy_history?: AgyHistoryAudit;
  summary: {
    agent_count: number; candidate_close_handles: string[]; candidate_compact_handles: string[];
    candidate_rotate_handles: string[]; idle_shell_pane_ids: string[];
    worktree_count: number; candidate_remove_worktrees: string[]; protected_worktrees: string[];
  };
}

function fetchTmuxState(env: StaffEnv) {
  const ls = env.run(["tmux", "ls"]);
  if (ls.exitCode !== 0) return { running: false, sessions: [] as string[], panes: [] as TmuxPane[] };
  const sessions = ls.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const res = env.run(["tmux", "list-panes", "-a", "-F", "#{session_name}:#{window_index}.#{pane_index}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}"]);
  const panes = res.exitCode !== 0 ? [] : res.stdout.split(/\r?\n/).filter((l) => l.trim()).map((line) => {
    const [target = "", pidRaw = "", command = "", cwd = ""] = line.split("\t");
    const pid = Number.parseInt(pidRaw, 10);
    return { target, pid: Number.isFinite(pid) ? pid : null, command, cwd };
  });
  return { running: true, sessions, panes };
}

function fetchMoshiHookProcesses(env: StaffEnv): ProcessEntry[] {
  const res = env.run(["ps", "-eo", "pid,ppid,etime,args"]);
  if (res.exitCode !== 0) return [];
  return res.stdout.split(/\r?\n/).slice(1).flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m && m[4]!.includes("moshi-hook")
      ? [{ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3]!, cmd: m[4]! }]
      : [];
  });
}

/** Stat-only native history size measurement. Never opens transcript contents. */
export function measureSessionHistory(
  agent: RawAgentItem,
  pane: HerdrPane | undefined,
  env: StaffEnv,
  rotateMb: { agy: number; omp: number } = { agy: 25, omp: 20 },
): HistoryInfo {
  const source = agent.source.toLowerCase();
  const agyBytes = rotateMb.agy * 1_000_000;
  const ompBytes = rotateMb.omp * 1_000_000;
  const unknown = (kind: HistoryInfo["kind"], threshold: number | null, reason: string, paths: string[] = []): HistoryInfo => ({
    kind, status: "unknown", paths, bytes: null, threshold_bytes: threshold, needs_rotation: false, reason,
  });

  if (source === "antigravity" || source === "agy") {
    if (!hasSessionId(agent.sessionId)) return unknown("agy", agyBytes, "missing sessionId");
    const base = join(env.agyConversationsDir ?? join(env.homeDir, ".gemini", "antigravity-cli", "conversations"), `${agent.sessionId}.db`);
    const paths: string[] = [];
    let bytes = 0;
    for (const p of [base, `${base}-wal`]) {
      try { const info = statSync(p); if (info.isFile()) { paths.push(p); bytes += info.size; } } catch { /* absent */ }
    }
    return paths.length === 0
      ? unknown("agy", agyBytes, `history database not found for session ${agent.sessionId}`)
      : { kind: "agy", status: "measured", paths, bytes, threshold_bytes: agyBytes, needs_rotation: bytes >= agyBytes };
  }

  if (source === "omp") {
    if (!hasSessionId(agent.sessionId)) return unknown("omp", ompBytes, "missing sessionId");
    const sessionPath = pane?.agent_session?.kind === "path" && typeof pane.agent_session.value === "string" ? pane.agent_session.value : null;
    if (!sessionPath) return unknown("omp", ompBytes, "no exact session .jsonl path reported by Herdr agent_session");
    try {
      const info = statSync(sessionPath);
      if (!info.isFile()) return unknown("omp", ompBytes, "session path is not a regular file", [sessionPath]);
      return { kind: "omp", status: "measured", paths: [sessionPath], bytes: info.size, threshold_bytes: ompBytes, needs_rotation: info.size >= ompBytes };
    } catch {
      return unknown("omp", ompBytes, "session .jsonl file not accessible", [sessionPath]);
    }
  }

  return unknown("unknown", null, `unsupported session source '${agent.source}'`);
}

function tasksForAgent(agent: RawAgentItem, openTasks: RawTaskItem[], tidyHandle?: string | null): RawTaskItem[] {
  const aliases = new Set(agentHandleAliases(agent.source, agent.sessionId, tidyHandle, agent.paneId));
  return openTasks.filter((t) => {
    if (t.sessionId) return hasSessionId(agent.sessionId) && t.sessionId === agent.sessionId;
    if (agent.paneId && t.paneId === agent.paneId) return true;
    return aliases.has(t.handle);
  });
}

function discoverPrimaryRepos(panes: HerdrPane[], explicitRepos: string[], env: StaffEnv): string[] {
  const seen = new Set<string>();
  const repos: string[] = [];
  for (const dir of [...explicitRepos, ...panes.flatMap((p) => [p.cwd, p.foreground_cwd].filter((v): v is string => Boolean(v)))]) {
    const primary = resolvePrimaryRepo(dir, env);
    if (!primary) continue;
    const norm = normalizePath(primary);
    if (!seen.has(norm)) { seen.add(norm); repos.push(norm); }
  }
  return repos;
}

export function buildAuditReport(env: StaffEnv, options: AuditOptions = {}): AuditReport {
  const warnings: string[] = [];
  const cfg = loadChiefStaffConfig(options.configPath ?? env.configPath, warnings);
  const idle = options.idle ?? cfg.idle;
  const targetRef = options.targetRef ?? cfg.target_ref;
  const keepHandles = new Set(cfg.keep_handles);
  const keepProjects = new Set(cfg.keep_projects);
  const keepBranches = new Set(cfg.keep_branches);

  const rawAgents = fetchAgents(env, warnings);
  const tasks = fetchTasks(env, warnings);
  const tidyCandidates = fetchTidyPreview(env, idle, warnings);
  const herdr = fetchHerdrState(env, warnings);
  const tmux = fetchTmuxState(env);
  const moshiHookProcesses = fetchMoshiHookProcesses(env);

  const paneById = new Map(herdr.panes.map((p) => [p.pane_id, p]));
  const tidyBySessionId = new Map(tidyCandidates.filter((c) => c.sessionId).map((c) => [c.sessionId!, c]));
  const tidyByHandle = new Map(tidyCandidates.filter((c) => c.handle).map((c) => [c.handle!, c]));
  const tidyByPaneId = new Map(tidyCandidates.filter((c) => c.paneId).map((c) => [c.paneId!, c]));

  const chiefPaneIds = new Set<string>();
  const chiefTabIds = new Set<string>();
  const chiefWorkspaceIds = new Set<string>();
  for (const a of rawAgents) {
    if (!a.chief) continue;
    if (a.paneId) chiefPaneIds.add(a.paneId);
    if (a.tabId) chiefTabIds.add(a.tabId);
    const ws = a.paneId ? paneById.get(a.paneId)?.workspace_id : undefined;
    if (ws) chiefWorkspaceIds.add(ws);
  }

  const handleByPaneId = new Map<string, string>();
  for (const raw of rawAgents) {
    if (raw.paneId) handleByPaneId.set(raw.paneId, agentHandle(raw.source, raw.sessionId, raw.paneId));
  }

  const mergedPrCache = new Map<string, MergedPrEntry[] | null>();
  const worktrees: AuditedWorktree[] = [];
  for (const repo of discoverPrimaryRepos(herdr.panes, options.repos ?? [], env)) {
    if (!options.skipFetch) {
      const f = env.run(["git", "-C", repo, "fetch", "origin", "--prune"]);
      if (f.exitCode !== 0) warnings.push(`git fetch origin failed for ${repo} (exit ${f.exitCode})`);
    }
    const wt = env.run(["git", "-C", repo, "worktree", "list", "--porcelain"]);
    if (wt.exitCode !== 0) { warnings.push(`git worktree list --porcelain failed for ${repo}`); continue; }
    for (const entry of parseWorktreePorcelain(wt.stdout).slice(1)) {
      worktrees.push(auditWorktree(repo, entry, herdr.panes, handleByPaneId, targetRef, env, {
        skipGh: options.skipGh, mergedPrCache, chiefPaneIds, keepBranches,
      }));
    }
  }

  const wtMerged = (w: AuditedWorktree) => w.reachability.status === "reachable" || w.reachability.status === "merged_pr";
  const matchWorktreeForRaw = (raw: RawAgentItem, handle: string, cwd: string | null) =>
    worktrees.find((w) =>
      w.occupants.some((o) => (raw.paneId && o.pane_id === raw.paneId) || (hasSessionId(raw.sessionId) && o.handle !== null && o.handle === handle)) ||
      (cwd ? pathContains(w.path, cwd) : false),
    );

  const agents: AuditedAgent[] = rawAgents.map((raw) => {
    const sessionless = !hasSessionId(raw.sessionId);
    const sessionId = sessionless ? null : raw.sessionId!.trim();
    const handle = agentHandle(raw.source, sessionId, raw.paneId);
    const pane = raw.paneId ? paneById.get(raw.paneId) : undefined;
    const tidy = sessionless
      ? undefined
      : (tidyBySessionId.get(sessionId!)
        ?? (raw.paneId ? tidyByPaneId.get(raw.paneId) : undefined)
        ?? tidyByHandle.get(handle));
    const tidyHandle = tidy?.handle ?? null;
    const aliases = agentHandleAliases(raw.source, sessionId, tidyHandle, raw.paneId);
    const openTasks = tasksForAgent(raw, tasks.open, tidyHandle);
    const finishedTasks = tasksForAgent(raw, tasks.ended.filter((t) => (t.state ?? "").toLowerCase() === "finished"), tidyHandle);
    const history = measureSessionHistory(raw, pane, env, cfg.rotate_mb);
    const isChief = Boolean(raw.chief);
    const busy = isBusyStatus(raw.status);
    const finishedStatus = isFinishedAgentStatus(raw.status);
    const pinnedHandle = aliases.some((al) => keepHandles.has(al));
    const pinnedProject = Boolean(raw.project && keepProjects.has(raw.project));
    const pinnedBranch = Boolean(raw.branch && keepBranches.has(raw.branch));
    const isProtected = isChief || busy || openTasks.length > 0 || pinnedHandle || pinnedProject || pinnedBranch || sessionless;

    const wt = matchWorktreeForRaw(raw, handle, pane?.cwd ?? null);
    const wtOtherOccupants = wt ? wt.occupants.filter((o) => o.pane_id !== raw.paneId) : [];
    const wtSafe = wt ? (wt.exists && !wt.dirty && !wt.eligibility.protected && wtOtherOccupants.length === 0 && wtMerged(wt)) : false;

    const blockers: string[] = [];
    if (sessionless) blockers.push("missing sessionId");
    if (isChief) blockers.push("chief session");
    if (busy) blockers.push(`status is ${raw.status}`);
    if (openTasks.length > 0) blockers.push(`open task(s): ${openTasks.map((t) => t.id).join(", ")}`);
    if (pinnedHandle) blockers.push("pinned handle");
    if (pinnedProject) blockers.push("pinned project");
    if (pinnedBranch) blockers.push(`pinned branch: ${raw.branch}`);

    let closeReason: AuditedAgent["eligibility"]["close_reason"] = null;
    if (!isProtected) {
      if (wt) {
        if (finishedStatus && wtSafe) closeReason = "merged_wt";
        else if (!finishedStatus && tidy && wtSafe) closeReason = "tidy_idle";
        else if (!finishedStatus && !tidy) blockers.push(`status is ${raw.status}`);
        // When wt is unsafe, formatProdAudit emits why: "wt_blocked" with wt_why details.
      } else {
        if (finishedStatus && finishedTasks.length > 0) closeReason = "ended_task";
        else if (tidy) closeReason = "tidy_idle";
        else if (!finishedStatus) blockers.push(`status is ${raw.status}`);
        else blockers.push(`no finished task and not listed by moshi-hook chief tidy --idle ${idle}`);
      }
    }

    const candidateClose = !isProtected && (wt ? (closeReason !== null && wtSafe) : closeReason !== null);
    const candidateRotate = !sessionless && history.needs_rotation;
    const contextRemaining = typeof raw.contextRemaining === "number" ? raw.contextRemaining : null;
    const candidateCompact =
      !sessionless &&
      raw.source.toLowerCase() === "antigravity" &&
      finishedStatus &&
      contextRemaining !== null && contextRemaining <= COMPACT_CONTEXT_REMAINING_MAX &&
      !candidateClose && !candidateRotate && !(wt && !wtSafe && finishedStatus);

    return {
      handle, tidy_handle: tidyHandle, source: raw.source, session_id: sessionId,
      pane_id: raw.paneId ?? null, tab_id: raw.tabId ?? pane?.tab_id ?? null,
      workspace_id: pane?.workspace_id ?? null, project: raw.project ?? null,
      title: raw.title ?? null, status: raw.status, chief: isChief,
      context_remaining: contextRemaining, branch: raw.branch ?? null,
      cwd: pane?.cwd ?? null, foreground_cwd: pane?.foreground_cwd ?? null,
      idle_seconds: tidy?.idleSeconds ?? null, tidy_candidate: Boolean(tidy),
      open_tasks: openTasks.map((t) => t.id),
      finished_tasks: finishedTasks.map((t) => t.id),
      history,
      eligibility: { protected: isProtected, candidate_close: candidateClose, close_reason: candidateClose ? closeReason : null, candidate_compact: candidateCompact, candidate_rotate: candidateRotate, blockers },
    };
  });

  const idleShellPanes: IdleShellPane[] = herdr.panes
    .filter((p) => !p.agent && !handleByPaneId.has(p.pane_id))
    .map((p) => {
      const blockers: string[] = [];
      let isProtected = false;
      if (chiefWorkspaceIds.has(p.workspace_id) || chiefTabIds.has(p.tab_id)) { isProtected = true; blockers.push("inside Chief workspace/tab"); }
      if (isBusyStatus(p.agent_status)) { isProtected = true; blockers.push(`pane status is ${p.agent_status}`); }
      return {
        pane_id: p.pane_id, workspace_id: p.workspace_id, tab_id: p.tab_id,
        cwd: p.cwd ?? null, foreground_cwd: p.foreground_cwd ?? null, terminal_title: p.terminal_title ?? null,
        protected: isProtected, candidate_close: !isProtected, blockers,
      };
    });

  const agyHistory = options.skipAgyHistory ? null : auditAgyHistory(env, cfg.agy_history, warnings);

  return {
    generated_at: new Date(env.nowMs ?? Date.now()).toISOString(),
    idle_threshold: idle, target_ref: targetRef, warnings,
    chief_workspace_ids: [...chiefWorkspaceIds], chief_tab_ids: [...chiefTabIds], chief_pane_ids: [...chiefPaneIds],
    agents, tasks: { open: tasks.open, ended_count: tasks.ended.length }, tidy_preview: tidyCandidates,
    multiplexers: {
      tmux_running: tmux.running, tmux_sessions: tmux.sessions, tmux_panes: tmux.panes,
      moshi_hook_processes: moshiHookProcesses, herdr_workspaces: herdr.workspaces,
      herdr_tabs: herdr.tabs, idle_shell_panes: idleShellPanes,
    },
    worktrees,
    ...(agyHistory ? { agy_history: agyHistory } : {}),
    summary: {
      agent_count: agents.length,
      candidate_close_handles: agents.filter((a) => a.eligibility.candidate_close).map((a) => a.handle),
      candidate_compact_handles: agents.filter((a) => a.eligibility.candidate_compact).map((a) => a.handle),
      candidate_rotate_handles: agents.filter((a) => a.eligibility.candidate_rotate).map((a) => a.handle),
      idle_shell_pane_ids: idleShellPanes.filter((p) => p.candidate_close).map((p) => p.pane_id),
      worktree_count: worktrees.length,
      candidate_remove_worktrees: worktrees.filter((w) => w.eligibility.candidate_remove).map((w) => w.path),
      protected_worktrees: worktrees.filter((w) => w.eligibility.protected).map((w) => w.path),
    },
  };
}

function terseCode(blocker: string, idleThreshold: string): string {
  if (blocker === "missing sessionId") return "no_session";
  if (blocker === "chief session" || blocker === "occupied by Chief") return "chief";
  if (blocker === "pinned handle") return "pin:h";
  if (blocker === "pinned project") return "pin:p";
  if (blocker.startsWith("pinned branch:")) return "pin:b";
  const status = /^status is (\S+)$/.exec(blocker);
  if (status) return status[1]!.toLowerCase();
  const tasks = /^open task\(s\): (.+)$/.exec(blocker);
  if (tasks) return `task:${tasks[1]!.replaceAll(", ", ",")}`;
  if (blocker.startsWith("not listed by moshi-hook chief tidy --idle ")) return `idle<${idleThreshold}`;
  if (blocker.startsWith("no finished task and not listed by moshi-hook chief tidy --idle ")) return `no_finished_task,idle<${idleThreshold}`;
  const dirty = /^worktree has (\d+) uncommitted change\(s\)$/.exec(blocker);
  if (dirty) return `dirty(${dirty[1]})`;
  const occBusy = /^occupant pane (\S+) is (\S+)$/.exec(blocker);
  if (occBusy) return `occ:${occBusy[1]}:${occBusy[2]!.toLowerCase()}`;
  const occ = /^occupied by pane (\S+)/.exec(blocker);
  if (occ) return `occ:${occ[1]}`;
  if (blocker.startsWith("checkout directory already missing")) return "missing";
  if (
    blocker.includes("gh PR query failed") ||
    blocker.includes("has no merge commit SHA") ||
    blocker.includes("HEAD SHA is missing") ||
    (blocker.includes("target ref '") && blocker.includes("' not found")) ||
    blocker.includes("is unknown relative to")
  ) return "reach_unknown";
  if (blocker.includes("is not an ancestor of") || blocker.includes("is not reachable from")) return "unmerged";
  return blocker;
}

export interface ProdAuditAgentMeta {
  h: string;
  th?: string;
  p: string;
  t?: string;
  pane?: string;
  ws?: string;
  tab?: string;
  idle_s?: number;
}

export interface ProdAuditCloseEntry {
  h?: string;
  th?: string;
  p?: string;
  t?: string;
  pane?: string;
  ws?: string;
  tab?: string;
  idle_s?: number;
  wt?: string;
  br?: string;
  clean?: true;
  occ?: 0;
  reach?: "reachable" | "merged_pr";
  pr?: number;
  br_del?: "safe_d" | "merged_pr_D";
  why_close?: "merged_wt" | "ended_task" | "tidy_idle";
}

export interface ProdAuditShellEntry {
  pane: string;
  ws: string;
  tab: string;
  ws_label?: string;
  cwd: string | null;
  fg_cwd?: string;
  title?: string;
  closes_tab?: true;
  closes_ws?: true;
}

export interface ProdAuditKeepEntry {
  h?: string;
  th?: string;
  p: string;
  t?: string;
  pane?: string;
  ws?: string;
  tab?: string;
  idle_s?: number;
  wt?: string;
  br?: string;
  pr?: number;
  why: string;
  wt_why?: string;
}

export interface ProdAuditReport {
  warn?: string[];
  compact?: Array<ProdAuditAgentMeta & { ctx: number | null }>;
  rotate?: Array<ProdAuditAgentMeta & { kind: "agy" | "omp"; mb: number; max_mb: number }>;
  close?: ProdAuditCloseEntry[];
  shells?: ProdAuditShellEntry[];
  agy_history?: AgyHistoryAudit;
  keep?: ProdAuditKeepEntry[];
}

function agentMeta(a: AuditedAgent): ProdAuditAgentMeta {
  const p = a.project ?? a.title ?? a.handle;
  const meta: ProdAuditAgentMeta = { h: a.handle, p };
  if (a.tidy_handle && a.tidy_handle !== a.handle) meta.th = a.tidy_handle;
  if (a.title && a.title !== p) meta.t = a.title;
  if (a.pane_id) meta.pane = a.pane_id;
  if (a.workspace_id) meta.ws = a.workspace_id;
  if (a.tab_id) meta.tab = a.tab_id;
  if (a.idle_seconds !== null) meta.idle_s = a.idle_seconds;
  return meta;
}

function attachWorktreeMeta(entry: ProdAuditCloseEntry, wt: AuditedWorktree) {
  entry.wt = wt.path;
  if (wt.branch) entry.br = wt.branch;
  entry.clean = true;
  entry.occ = 0;
  if (wt.reachability.status === "reachable" || wt.reachability.status === "merged_pr") {
    entry.reach = wt.reachability.status;
    if (wt.branch) entry.br_del = wt.reachability.status === "merged_pr" ? "merged_pr_D" : "safe_d";
  }
  if (wt.reachability.pr_number !== null) entry.pr = wt.reachability.pr_number;
}

/**
 * High-signal production JSON output: disjoint action buckets with full handles,
 * pre-joined agents and linked worktrees, single-command confirmation metadata,
 * terse blocker codes, and empty/default noise omitted.
 */
export function formatProdAudit(report: AuditReport): ProdAuditReport {
  const consumedWt = new Set<string>();
  const compact: NonNullable<ProdAuditReport["compact"]> = [];
  const rotate: NonNullable<ProdAuditReport["rotate"]> = [];
  const close: ProdAuditCloseEntry[] = [];
  const keep: ProdAuditKeepEntry[] = [];

  const wtMerged = (w: AuditedWorktree) => w.reachability.status === "reachable" || w.reachability.status === "merged_pr";
  const matchWorktree = (a: AuditedAgent) =>
    report.worktrees.find((w) =>
      w.occupants.some((o) => (a.pane_id && o.pane_id === a.pane_id) || (hasSessionId(a.session_id) && o.handle !== null && o.handle === a.handle)) ||
      (a.cwd ? pathContains(w.path, a.cwd) : false),
    );
  const wsById = new Map(report.multiplexers.herdr_workspaces.map((w) => [w.workspace_id, w]));
  const tabById = new Map(report.multiplexers.herdr_tabs.map((t) => [t.tab_id, t]));

  for (const a of report.agents) {
    const meta = agentMeta(a);
    const wt = matchWorktree(a);
    if (wt) consumedWt.add(wt.path);

    if (a.eligibility.candidate_compact) compact.push({ ...meta, ctx: a.context_remaining });
    if (a.eligibility.candidate_rotate && a.history.bytes !== null && (a.history.kind === "agy" || a.history.kind === "omp")) {
      rotate.push({
        ...meta,
        kind: a.history.kind,
        mb: Number((a.history.bytes / 1_000_000).toFixed(1)),
        max_mb: a.history.threshold_bytes !== null ? Number((a.history.threshold_bytes / 1_000_000).toFixed(1)) : 0,
      });
    }

    if (a.eligibility.candidate_close) {
      if (wt) {
        const otherOccupants = wt.occupants.filter((o) => o.pane_id !== a.pane_id);
        if (wt.exists && !wt.dirty && !wt.eligibility.protected && otherOccupants.length === 0 && wtMerged(wt)) {
          const entry: ProdAuditCloseEntry = { ...meta };
          if (a.eligibility.close_reason) entry.why_close = a.eligibility.close_reason;
          attachWorktreeMeta(entry, wt);
          close.push(entry);
        } else {
          const wtReasons = [...new Set(
            wt.eligibility.blockers
              .map((b) => terseCode(b, report.idle_threshold))
              .filter((code) => !code.startsWith(`occ:${a.pane_id ?? "\0"}`)),
          )];
          const keepEntry: ProdAuditKeepEntry = { ...meta, wt: wt.path, why: "wt_blocked", wt_why: wtReasons.join(",") || "blocked" };
          if (wt.branch) keepEntry.br = wt.branch;
          if (wt.reachability.pr_number !== null) keepEntry.pr = wt.reachability.pr_number;
          keep.push(keepEntry);
        }
      } else {
        const entry: ProdAuditCloseEntry = { ...meta };
        if (a.eligibility.close_reason) entry.why_close = a.eligibility.close_reason;
        close.push(entry);
      }
    } else if (!a.eligibility.protected && wt && isFinishedAgentStatus(a.status)) {
      const wtReasons = [...new Set(
        wt.eligibility.blockers
          .map((b) => terseCode(b, report.idle_threshold))
          .filter((code) => !code.startsWith(`occ:${a.pane_id ?? "\0"}`)),
      )];
      const keepEntry: ProdAuditKeepEntry = { ...meta, wt: wt.path, why: "wt_blocked", wt_why: wtReasons.join(",") || "blocked" };
      if (wt.branch) keepEntry.br = wt.branch;
      if (wt.reachability.pr_number !== null) keepEntry.pr = wt.reachability.pr_number;
      keep.push(keepEntry);
    } else {
      const agentCodes = [...new Set(a.eligibility.blockers.map((b) => terseCode(b, report.idle_threshold)))];
      const keepEntry: ProdAuditKeepEntry = { ...meta, why: agentCodes.join(",") || "kept" };
      if (wt) {
        keepEntry.wt = wt.path;
        if (wt.branch) keepEntry.br = wt.branch;
        if (wt.reachability.pr_number !== null) keepEntry.pr = wt.reachability.pr_number;
        const wtCodes = [...new Set(
          wt.eligibility.blockers
            .map((b) => terseCode(b, report.idle_threshold))
            .filter((code) => !code.startsWith(`occ:${a.pane_id ?? "\0"}`)),
        )];
        if (wtCodes.length) keepEntry.wt_why = wtCodes.join(",");
      }
      keep.push(keepEntry);
    }
  }

  for (const wt of report.worktrees) {
    if (consumedWt.has(wt.path)) continue;
    if (wt.eligibility.candidate_remove) {
      const entry: ProdAuditCloseEntry = {};
      attachWorktreeMeta(entry, wt);
      close.push(entry);
    } else {
      const codes = [...new Set(wt.eligibility.blockers.map((b) => terseCode(b, report.idle_threshold)))];
      const keepEntry: ProdAuditKeepEntry = { p: wt.branch ?? wt.path, wt: wt.path, why: codes.join(",") || "kept" };
      if (wt.branch) keepEntry.br = wt.branch;
      if (wt.reachability.pr_number !== null) keepEntry.pr = wt.reachability.pr_number;
      keep.push(keepEntry);
    }
  }

  const shells: ProdAuditShellEntry[] = report.multiplexers.idle_shell_panes
    .filter((p) => p.candidate_close)
    .map((p) => {
      const ws = wsById.get(p.workspace_id);
      const tab = tabById.get(p.tab_id);
      const closesTab = tab?.pane_count === 1;
      const closesWs = closesTab && (ws?.tab_count === 1 || ws?.pane_count === 1);
      const entry: ProdAuditShellEntry = { pane: p.pane_id, ws: p.workspace_id, tab: p.tab_id, cwd: p.cwd };
      if (ws?.label) entry.ws_label = ws.label;
      if (p.foreground_cwd && p.foreground_cwd !== p.cwd) entry.fg_cwd = p.foreground_cwd;
      if (p.terminal_title) entry.title = p.terminal_title;
      if (closesTab) entry.closes_tab = true;
      if (closesWs) entry.closes_ws = true;
      return entry;
    });

  const out: ProdAuditReport = {};
  if (report.warnings.length) out.warn = report.warnings;
  if (compact.length) out.compact = compact;
  if (rotate.length) out.rotate = rotate;
  if (close.length) out.close = close;
  if (shells.length) out.shells = shells;
  if (report.agy_history && report.agy_history.matched_main + report.agy_history.matched_subagents > 0) {
    out.agy_history = report.agy_history;
  }
  if (keep.length) out.keep = keep;
  return out;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        idle: { type: "string" },
        target: { type: "string" },
        config: { type: "string" },
        repo: { type: "string", multiple: true, default: [] },
        "skip-gh": { type: "boolean", default: false },
        "skip-fetch": { type: "boolean", default: false },
        "skip-agy-history": { type: "boolean", default: false },
        full: { type: "boolean", default: false },
        pretty: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("Usage: mise x bun -- bun --no-env-file audit.ts [--idle 30m] [--target origin/main] [--config <path>] [--repo <path>...] [--skip-gh] [--skip-fetch] [--skip-agy-history] [--full] [--pretty]");
      process.exit(0);
    }
    const report = buildAuditReport(defaultEnv(), {
      idle: values.idle, targetRef: values.target, configPath: values.config, repos: values.repo,
      skipGh: values["skip-gh"], skipFetch: values["skip-fetch"], skipAgyHistory: values["skip-agy-history"],
    });
    const payload = values.full ? report : formatProdAudit(report);
    console.log(values.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
