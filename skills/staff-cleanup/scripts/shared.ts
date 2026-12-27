import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export const AGY_ROTATE_BYTES = 25_000_000;
export const OMP_ROTATE_BYTES = 20_000_000;
export const COMPACT_CONTEXT_REMAINING_MAX = 30;
export const DEFAULT_IDLE_DURATION = "30m";
export const DEFAULT_TARGET_REF = "origin/main";
export const DEFAULT_AGY_HISTORY_OLDER_THAN = "7d";
export const DEFAULT_AGY_HISTORY_KEEP_RECENT = 20;
export const AGY_HISTORY_SAFETY_MARGIN = 5;
export const AGY_DURATION_RE = /^\d+[smhdw]$/;

export interface AgyHistoryConfig {
  older_than: string;
  keep_recent: number;
}

export interface AgyHistoryAudit {
  older_than: string;
  keep_recent: number;
  matched_main: number;
  matched_subagents: number;
  reclaim_mb: number;
}

export interface ChiefStaffConfig {
  idle: string;
  target_ref: string;
  keep_handles: string[];
  keep_projects: string[];
  keep_branches: string[];
  rotate_mb: { agy: number; omp: number };
  agy_history: AgyHistoryConfig | null;
}

export const DEFAULT_CHIEF_STAFF_CONFIG: ChiefStaffConfig = {
  idle: DEFAULT_IDLE_DURATION,
  target_ref: DEFAULT_TARGET_REF,
  keep_handles: [],
  keep_projects: [],
  keep_branches: [],
  rotate_mb: { agy: 25, omp: 20 },
  agy_history: {
    older_than: DEFAULT_AGY_HISTORY_OLDER_THAN,
    keep_recent: DEFAULT_AGY_HISTORY_KEEP_RECENT,
  },
};

export interface CommandResult { exitCode: number; stdout: string; stderr: string; }
export type CommandRunner = (cmd: string[], options?: { cwd?: string }) => CommandResult;

export interface StaffEnv {
  homeDir: string;
  run: CommandRunner;
  hasBinary?: (name: string) => boolean;
  nowMs?: number;
  configPath?: string;
  agyConversationsDir?: string;
  agySettingsPath?: string;
}

export interface RawAgentItem {
  source: string;
  sessionId?: string | null;
  tabId?: string;
  paneId?: string;
  title?: string;
  project?: string;
  status: string;
  chief?: boolean;
  contextRemaining?: number;
  branch?: string;
}

export interface RawTaskItem {
  id: string;
  handle: string;
  sessionId?: string;
  paneId?: string;
  brief?: string;
  state: string;
  startedAt?: number;
}

export interface RawTidyCandidate {
  handle?: string;
  source?: string;
  sessionId?: string;
  paneId?: string;
  tabId?: string;
  project?: string;
  title?: string;
  status?: string;
  idleSeconds?: number;
}

export interface HerdrWorkspace {
  workspace_id: string;
  label?: string;
  number?: number;
  active_tab_id?: string;
  agent_status?: string;
  focused?: boolean;
  pane_count?: number;
  tab_count?: number;
}

export interface HerdrTab {
  tab_id: string;
  workspace_id: string;
  label?: string;
  number?: number;
  pane_count?: number;
  agent_status?: string;
  focused?: boolean;
}

export interface HerdrPane {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  cwd?: string;
  foreground_cwd?: string;
  agent?: string;
  agent_session?: { agent?: string; kind?: string; source?: string; value?: string };
  agent_status?: string;
  focused?: boolean;
  terminal_title?: string;
}

export interface HistoryInfo {
  kind: "agy" | "omp" | "unknown";
  status: "measured" | "unknown";
  paths: string[];
  bytes: number | null;
  threshold_bytes: number | null;
  needs_rotation: boolean;
  reason?: string;
}

export interface AgentEligibility {
  protected: boolean;
  candidate_close: boolean;
  close_reason: "merged_wt" | "ended_task" | "tidy_idle" | null;
  candidate_compact: boolean;
  candidate_rotate: boolean;
  blockers: string[];
}

export interface AuditedAgent {
  handle: string;
  tidy_handle: string | null;
  source: string;
  session_id: string | null;
  pane_id: string | null;
  tab_id: string | null;
  workspace_id: string | null;
  project: string | null;
  title: string | null;
  status: string;
  chief: boolean;
  context_remaining: number | null;
  branch: string | null;
  cwd: string | null;
  foreground_cwd: string | null;
  idle_seconds: number | null;
  tidy_candidate: boolean;
  open_tasks: string[];
  finished_tasks: string[];
  history: HistoryInfo;
  eligibility: AgentEligibility;
}

export interface WorktreeEntry {
  path: string;
  head_sha: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
}

export interface WorktreeOccupant {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent: string | null;
  agent_status: string | null;
  handle: string | null;
  cwd: string | null;
  foreground_cwd: string | null;
  matched_via: "cwd" | "foreground_cwd" | "both";
}

export interface MergeReachability {
  target_ref: string;
  status: "reachable" | "merged_pr" | "unmerged" | "unknown";
  pr_number: number | null;
  pr_url: string | null;
  merge_commit_sha: string | null;
  reason?: string;
}

export interface AuditedWorktree extends WorktreeEntry {
  primary_repo: string;
  exists: boolean;
  dirty: boolean;
  status_entries: string[];
  occupants: WorktreeOccupant[];
  reachability: MergeReachability;
  eligibility: {
    protected: boolean;
    candidate_remove: boolean;
    blockers: string[];
  };
}

export interface MergedPrEntry {
  number: number;
  url: string;
  headRefOid: string;
  mergeCommit?: { oid?: string } | null;
}

export function defaultCommandRunner(cmd: string[], options?: { cwd?: string }): CommandResult {
  try {
    const proc = Bun.spawnSync(cmd, { cwd: options?.cwd, stdout: "pipe", stderr: "pipe" });
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  } catch (error) {
    return { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export const defaultConfigPath = (homeDir: string) => join(homeDir, ".moshi", "chief", "chief-staff.json");

export function defaultEnv(): StaffEnv {
  const homeDir = process.env.HOME ?? "";
  return {
    homeDir,
    run: defaultCommandRunner,
    hasBinary: (name: string) => typeof Bun.which(name) === "string",
    nowMs: Date.now(),
    configPath: defaultConfigPath(homeDir),
    agyConversationsDir: join(homeDir, ".gemini", "antigravity-cli", "conversations"),
    agySettingsPath: join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
  };
}

export function safeJson<T>(raw: string): T | null {
  try { return JSON.parse(raw) as T; } catch { return null; }
}

const cloneDefaultAgyHistory = (): AgyHistoryConfig => ({
  older_than: DEFAULT_AGY_HISTORY_OLDER_THAN,
  keep_recent: DEFAULT_AGY_HISTORY_KEEP_RECENT,
});

const cloneDefaultConfig = (): ChiefStaffConfig => ({
  ...DEFAULT_CHIEF_STAFF_CONFIG,
  keep_handles: [],
  keep_projects: [],
  keep_branches: [],
  rotate_mb: { ...DEFAULT_CHIEF_STAFF_CONFIG.rotate_mb },
  agy_history: cloneDefaultAgyHistory(),
});

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];

export function loadChiefStaffConfig(configPath: string | undefined, warnings: string[]): ChiefStaffConfig {
  if (!configPath || !existsSync(configPath)) return cloneDefaultConfig();
  const parsed = safeJson<Record<string, unknown>>(readFileSync(configPath, "utf8"));
  if (!parsed || typeof parsed !== "object") {
    warnings.push(`invalid JSON in ${configPath}; using defaults`);
    return cloneDefaultConfig();
  }
  const rot = (parsed.rotate_mb && typeof parsed.rotate_mb === "object" ? parsed.rotate_mb : {}) as Record<string, unknown>;
  let agyHistory: AgyHistoryConfig | null = cloneDefaultAgyHistory();
  if (parsed.agy_history === null || parsed.agy_history === false) {
    agyHistory = null;
  } else if (parsed.agy_history !== undefined) {
    if (typeof parsed.agy_history !== "object" || Array.isArray(parsed.agy_history)) {
      warnings.push(`invalid agy_history in ${configPath}; using defaults`);
    } else {
      const ah = parsed.agy_history as Record<string, unknown>;
      let olderThan = DEFAULT_AGY_HISTORY_OLDER_THAN;
      if (typeof ah.older_than === "string" && AGY_DURATION_RE.test(ah.older_than.trim())) {
        olderThan = ah.older_than.trim();
      } else if (ah.older_than !== undefined) {
        warnings.push(`invalid agy_history.older_than in ${configPath}; using default ${DEFAULT_AGY_HISTORY_OLDER_THAN}`);
      }
      let keepRecent = DEFAULT_AGY_HISTORY_KEEP_RECENT;
      if (typeof ah.keep_recent === "number" && Number.isInteger(ah.keep_recent) && ah.keep_recent >= 0) {
        keepRecent = ah.keep_recent;
      } else if (ah.keep_recent !== undefined) {
        warnings.push(`invalid agy_history.keep_recent in ${configPath}; using default ${DEFAULT_AGY_HISTORY_KEEP_RECENT}`);
      }
      agyHistory = { older_than: olderThan, keep_recent: keepRecent };
    }
  }
  return {
    idle: typeof parsed.idle === "string" && parsed.idle.trim() ? parsed.idle.trim() : DEFAULT_IDLE_DURATION,
    target_ref: typeof parsed.target_ref === "string" && parsed.target_ref.trim() ? parsed.target_ref.trim() : DEFAULT_TARGET_REF,
    keep_handles: stringList(parsed.keep_handles),
    keep_projects: stringList(parsed.keep_projects),
    keep_branches: stringList(parsed.keep_branches),
    rotate_mb: {
      agy: typeof rot.agy === "number" && rot.agy > 0 ? rot.agy : DEFAULT_CHIEF_STAFF_CONFIG.rotate_mb.agy,
      omp: typeof rot.omp === "number" && rot.omp > 0 ? rot.omp : DEFAULT_CHIEF_STAFF_CONFIG.rotate_mb.omp,
    },
    agy_history: agyHistory,
  };
}

const AGY_CLEAN_MAIN_SUB_RE =
  /^Matched\s+(\d+)\s+main\s+conversation\(s\)\s+and\s+(\d+)\s+subagent\(s\)\s+to\s+delete\s+\(([0-9]+(?:\.[0-9]+)?)\s*(B|KB|MB|GB)\s+on\s+disk\):/im;
const AGY_CLEAN_FLAT_RE =
  /^Matched\s+(\d+)\s+conversation\(s\)\s+to\s+delete\s+\(([0-9]+(?:\.[0-9]+)?)\s*(B|KB|MB|GB)\s+on\s+disk\):/im;

function toReclaimMb(value: number, unit: string): number {
  const upper = unit.toUpperCase();
  const mb = upper === "GB" ? value * 1_000 : upper === "MB" ? value : upper === "KB" ? value / 1_000 : value / 1_000_000;
  return Number(mb.toFixed(3));
}

/** Parses `agy conversations clean` summary lines; returns null when nothing matched or unrecognized. */
export function parseAgyCleanOutput(
  output: string,
): { matched_main: number; matched_subagents: number; reclaim_mb: number } | null {
  if (!output) return null;
  const mainSub = AGY_CLEAN_MAIN_SUB_RE.exec(output);
  if (mainSub) {
    const matchedMain = Number.parseInt(mainSub[1]!, 10);
    const matchedSubagents = Number.parseInt(mainSub[2]!, 10);
    if (matchedMain + matchedSubagents <= 0) return null;
    const reclaimMb = toReclaimMb(Number.parseFloat(mainSub[3]!), mainSub[4]!);
    return { matched_main: matchedMain, matched_subagents: matchedSubagents, reclaim_mb: reclaimMb };
  }
  const flat = AGY_CLEAN_FLAT_RE.exec(output);
  if (flat) {
    const matchedMain = Number.parseInt(flat[1]!, 10);
    if (matchedMain <= 0) return null;
    const reclaimMb = toReclaimMb(Number.parseFloat(flat[2]!), flat[3]!);
    return { matched_main: matchedMain, matched_subagents: 0, reclaim_mb: reclaimMb };
  }
  return null;
}

export function isAgyAvailable(env: StaffEnv): boolean {
  return env.hasBinary ? env.hasBinary("agy") : true;
}

/** Strictly read-only dry-run audit via `agy conversations clean --dry-run`. */
export function auditAgyHistory(
  env: StaffEnv,
  cfg: AgyHistoryConfig | null,
  warnings: string[],
): AgyHistoryAudit | null {
  if (!cfg || !isAgyAvailable(env)) return null;
  const res = env.run([
    "agy", "conversations", "clean",
    "--older-than", cfg.older_than,
    "--keep-recent", String(cfg.keep_recent),
    "--dry-run",
  ]);
  if (res.exitCode === 127) return null;
  if (res.exitCode !== 0) {
    warnings.push(`agy conversations clean --dry-run failed (exit ${res.exitCode})${res.stderr.trim() ? `: ${res.stderr.trim()}` : ""}`);
    return null;
  }
  const parsed = parseAgyCleanOutput(`${res.stdout}\n${res.stderr}`);
  if (!parsed) return null;
  return {
    older_than: cfg.older_than,
    keep_recent: cfg.keep_recent,
    ...parsed,
  };
}

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const hasSessionId = (sessionId: string | null | undefined): sessionId is string =>
  typeof sessionId === "string" && sessionId.trim().length > 0;

export const isUuidV7 = (sessionId: string | null | undefined) =>
  hasSessionId(sessionId) && UUID_V7_RE.test(sessionId.trim());

/** Canonical, collision-free agent handle using the full session ID (or `<source>@<paneId>` when sessionless). */
export const agentHandle = (
  source: string,
  sessionId: string | null | undefined,
  paneId?: string | null,
): string => {
  const safeSource = typeof source === "string" && source.trim().length > 0 ? source.trim() : "unknown";
  if (hasSessionId(sessionId)) return `${safeSource}:${sessionId.trim()}`;
  const safePane = typeof paneId === "string" && paneId.trim().length > 0 ? paneId.trim() : null;
  return safePane ? `${safeSource}@${safePane}` : `${safeSource}:unknown`;
};

/**
 * Exact, collision-safe aliases for matching an agent handle.
 * Never includes the 8-char timestamp prefix of a UUIDv7 session (e.g. omp),
 * which collides across sessions created within the same ~65.5s window.
 */
export function agentHandleAliases(
  source: string,
  sessionId: string | null | undefined,
  tidyHandle?: string | null,
  paneId?: string | null,
): string[] {
  const safeSource = typeof source === "string" && source.trim().length > 0 ? source.trim() : "unknown";
  const out = new Set([agentHandle(safeSource, sessionId, paneId)]);
  if (tidyHandle) out.add(tidyHandle);
  if (hasSessionId(sessionId)) {
    const sid = sessionId.trim();
    if (isUuidV7(sid)) {
      if (sid.length >= 13) out.add(`${safeSource}:${sid.slice(0, 13)}`);
    } else {
      out.add(`${safeSource}:${sid.slice(0, 8)}`);
      if (sid.length >= 13) out.add(`${safeSource}:${sid.slice(0, 13)}`);
    }
  }
  return [...out];
}

export function normalizePath(p: string): string {
  const resolved = resolve(p);
  try { return existsSync(resolved) ? realpathSync(resolved) : resolved; } catch { return resolved; }
}

export function pathContains(root: string, candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const r = normalizePath(root);
  const c = normalizePath(candidate);
  return c === r || c.startsWith(`${r}/`);
}

export const isBusyStatus = (status: string | undefined) => {
  const s = (status ?? "").toLowerCase();
  return s === "working" || s === "blocked" || s === "waiting";
};

export const isFinishedAgentStatus = (status: string | undefined) => {
  const s = (status ?? "").toLowerCase();
  return s === "idle" || s === "done";
};

function runJson<T>(env: StaffEnv, cmd: string[], warnings: string[]): T | null {
  const res = env.run(cmd);
  if (res.exitCode !== 0) {
    warnings.push(`${cmd.join(" ")} failed (exit ${res.exitCode})${res.stderr.trim() ? `: ${res.stderr.trim()}` : ""}`);
    return null;
  }
  const parsed = safeJson<T>(res.stdout);
  if (!parsed) warnings.push(`${cmd.join(" ")} returned invalid JSON`);
  return parsed;
}

export function fetchAgents(env: StaffEnv, warnings: string[]): RawAgentItem[] {
  const data = runJson<{ items?: unknown[]; local?: { items?: unknown[] } }>(
    env, ["moshi-hook", "chief", "agents", "--json"], warnings,
  );
  if (!data) return [];
  const rawItems = Array.isArray(data.local?.items)
    ? data.local.items
    : Array.isArray(data.items)
      ? data.items
      : null;
  if (!rawItems) {
    warnings.push("moshi-hook chief agents --json returned unexpected shape");
    return [];
  }
  return rawItems.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    const source = typeof item.source === "string" && item.source.trim().length > 0 ? item.source.trim() : "unknown";
    const sessionId = hasSessionId(item.sessionId as string | null | undefined) ? (item.sessionId as string).trim() : null;
    const status = typeof item.status === "string" && item.status.trim().length > 0 ? item.status.trim() : "unknown";
    return [{ ...(item as unknown as RawAgentItem), source, sessionId, status }];
  });
}

export function fetchTasks(env: StaffEnv, warnings: string[]): { open: RawTaskItem[]; ended: RawTaskItem[] } {
  const data = runJson<{ open?: RawTaskItem[]; ended?: RawTaskItem[] }>(
    env, ["moshi-hook", "chief", "tasks", "--json"], warnings,
  );
  return { open: Array.isArray(data?.open) ? data.open : [], ended: Array.isArray(data?.ended) ? data.ended : [] };
}

export function fetchTidyPreview(env: StaffEnv, idle: string, warnings: string[]): RawTidyCandidate[] {
  const data = runJson<{ candidates?: RawTidyCandidate[] }>(
    env, ["moshi-hook", "chief", "tidy", "--idle", idle, "--json"], warnings,
  );
  if (!data) return [];
  if (Array.isArray(data.candidates)) return data.candidates;
  if (data.candidates === undefined && Object.keys(data).length === 0) return [];
  warnings.push("moshi-hook chief tidy --json returned unexpected shape");
  return [];
}

export function fetchHerdrState(env: StaffEnv, warnings: string[]) {
  const workspaces = runJson<{ result?: { workspaces?: HerdrWorkspace[] } }>(env, ["herdr", "workspace", "list"], warnings)?.result?.workspaces ?? [];
  const tabs = runJson<{ result?: { tabs?: HerdrTab[] } }>(env, ["herdr", "tab", "list"], warnings)?.result?.tabs ?? [];
  const panes = runJson<{ result?: { panes?: HerdrPane[] } }>(env, ["herdr", "pane", "list"], warnings)?.result?.panes ?? [];
  return { workspaces, tabs, panes };
}

export function parseWorktreePorcelain(output: string): WorktreeEntry[] {
  return output.trim().split(/\r?\n\r?\n+/).filter(Boolean).flatMap((block) => {
    const entry: WorktreeEntry = { path: "", head_sha: null, branch: null, detached: false, bare: false, prunable: false };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) entry.path = line.slice(9).trim();
      else if (line.startsWith("HEAD ")) entry.head_sha = line.slice(5).trim();
      else if (line.startsWith("branch ")) entry.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      else if (line === "detached") entry.detached = true;
      else if (line === "bare") entry.bare = true;
      else if (line.startsWith("prunable")) entry.prunable = true;
    }
    return entry.path ? [entry] : [];
  });
}

export function resolvePrimaryRepo(worktreePath: string, env: StaffEnv): string | null {
  if (!existsSync(worktreePath)) return null;
  const res = env.run(["git", "-C", worktreePath, "worktree", "list", "--porcelain"]);
  return res.exitCode === 0 ? parseWorktreePorcelain(res.stdout)[0]?.path ?? null : null;
}

export function findWorktreeOccupants(
  worktreePath: string,
  panes: HerdrPane[],
  handleByPaneId: Map<string, string>,
): WorktreeOccupant[] {
  return panes.flatMap((pane) => {
    const matchCwd = pathContains(worktreePath, pane.cwd);
    const matchFg = pathContains(worktreePath, pane.foreground_cwd);
    if (!matchCwd && !matchFg) return [];
    return [{
      pane_id: pane.pane_id,
      workspace_id: pane.workspace_id,
      tab_id: pane.tab_id,
      agent: pane.agent ?? null,
      agent_status: pane.agent_status ?? null,
      handle: handleByPaneId.get(pane.pane_id) ?? null,
      cwd: pane.cwd ?? null,
      foreground_cwd: pane.foreground_cwd ?? null,
      matched_via: matchCwd && matchFg ? "both" : matchCwd ? "cwd" : "foreground_cwd",
    }];
  });
}

export function checkMergeReachability(
  primaryRepo: string,
  headSha: string | null,
  targetRef: string,
  env: StaffEnv,
  opts: { skipGh?: boolean; mergedPrCache?: Map<string, MergedPrEntry[] | null> } = {},
): MergeReachability {
  const result = (status: MergeReachability["status"], extra: Partial<MergeReachability> = {}): MergeReachability => ({
    target_ref: targetRef, status, pr_number: null, pr_url: null, merge_commit_sha: null, ...extra,
  });
  if (!headSha) return result("unknown", { reason: "HEAD SHA is missing" });
  if (env.run(["git", "-C", primaryRepo, "rev-parse", "--verify", targetRef]).exitCode !== 0) {
    return result("unknown", { reason: `target ref '${targetRef}' not found` });
  }
  if (env.run(["git", "-C", primaryRepo, "merge-base", "--is-ancestor", headSha, targetRef]).exitCode === 0) {
    return result("reachable");
  }
  if (opts.skipGh) {
    return result("unmerged", { reason: `HEAD ${headSha.slice(0, 7)} is not an ancestor of ${targetRef} (gh check skipped)` });
  }

  let prs = opts.mergedPrCache?.get(primaryRepo);
  if (prs === undefined) {
    const gh = env.run(["gh", "pr", "list", "--state", "merged", "--limit", "100", "--json", "number,url,headRefOid,mergeCommit"], { cwd: primaryRepo });
    prs = gh.exitCode === 0 ? safeJson<MergedPrEntry[]>(gh.stdout) : null;
    opts.mergedPrCache?.set(primaryRepo, prs);
  }
  if (!prs) return result("unknown", { reason: `HEAD ${headSha.slice(0, 7)} is not an ancestor of ${targetRef} and gh PR query failed` });

  const match = prs.find((pr) => pr.headRefOid === headSha);
  if (!match) return result("unmerged", { reason: `HEAD ${headSha.slice(0, 7)} is not an ancestor of ${targetRef} and matches no merged PR head SHA` });

  const mergeSha = match.mergeCommit?.oid ?? null;
  if (!mergeSha) return result("unknown", { pr_number: match.number, pr_url: match.url, reason: `merged PR #${match.number} has no merge commit SHA` });

  const merged = env.run(["git", "-C", primaryRepo, "merge-base", "--is-ancestor", mergeSha, targetRef]).exitCode === 0;
  return merged
    ? result("merged_pr", { pr_number: match.number, pr_url: match.url, merge_commit_sha: mergeSha })
    : result("unmerged", { pr_number: match.number, pr_url: match.url, merge_commit_sha: mergeSha, reason: `merged PR #${match.number} merge commit ${mergeSha.slice(0, 7)} is not reachable from ${targetRef}` });
}

export function auditWorktree(
  primaryRepo: string,
  entry: WorktreeEntry,
  panes: HerdrPane[],
  handleByPaneId: Map<string, string>,
  targetRef: string,
  env: StaffEnv,
  opts: {
    skipGh?: boolean;
    mergedPrCache?: Map<string, MergedPrEntry[] | null>;
    chiefPaneIds?: Set<string>;
    keepBranches?: Set<string>;
  } = {},
): AuditedWorktree {
  const exists = existsSync(entry.path);
  let dirty = false;
  let statusEntries: string[] = [];
  if (exists) {
    const st = env.run(["git", "-C", entry.path, "status", "--porcelain"]);
    if (st.exitCode === 0) {
      statusEntries = st.stdout.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
      dirty = statusEntries.length > 0;
    } else {
      dirty = true;
      statusEntries = [`<git status failed: exit ${st.exitCode}>`];
    }
  }

  const occupants = findWorktreeOccupants(entry.path, panes, handleByPaneId);
  const reachability = checkMergeReachability(primaryRepo, entry.head_sha, targetRef, env, opts);
  const chiefPanes = opts.chiefPaneIds ?? new Set<string>();
  const blockers: string[] = [];
  let isProtected = false;

  if (entry.branch && opts.keepBranches?.has(entry.branch)) { isProtected = true; blockers.push(`pinned branch: ${entry.branch}`); }
  if (occupants.some((o) => chiefPanes.has(o.pane_id))) { isProtected = true; blockers.push("occupied by Chief"); }
  if (!exists) blockers.push("checkout directory already missing (pane-only cleanup if occupied)");
  if (dirty) blockers.push(`worktree has ${statusEntries.length} uncommitted change(s)`);
  for (const o of occupants) {
    if (isBusyStatus(o.agent_status ?? undefined)) { isProtected = true; blockers.push(`occupant pane ${o.pane_id} is ${o.agent_status}`); }
    else blockers.push(`occupied by pane ${o.pane_id}${o.handle ? ` (${o.handle})` : ""}`);
  }
  const merged = reachability.status === "reachable" || reachability.status === "merged_pr";
  if (!merged) blockers.push(reachability.reason ?? `HEAD is ${reachability.status} relative to ${targetRef}`);

  return {
    ...entry, primary_repo: primaryRepo, exists, dirty, status_entries: statusEntries,
    occupants, reachability,
    eligibility: {
      protected: isProtected,
      candidate_remove: exists && !isProtected && !dirty && occupants.length === 0 && merged,
      blockers,
    },
  };
}
