#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_MUX = "herdr:default";
export const DEFAULT_TIMEOUT_MS = 45_000;
export const DEFAULT_POLL_INTERVAL_MS = 500;
export const MAX_RESUME_409_RETRIES = 4;
export const RESUME_RETRY_BASE_MS = 500;
export const RESUME_RETRY_MAX_MS = 2_000;
export const CHIEF_STAFF_CONFIG_REL = ".moshi/chief/chief-staff.json";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string[], options?: { cwd?: string }) => CommandResult;

export interface LaunchEnv {
  homeDir: string;
  cwd: string;
  herdrSocketPath?: string;
  configPath?: string;
  run: CommandRunner;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  exists?: (path: string) => boolean;
  isDir?: (path: string) => boolean;
  mkdir?: (path: string) => void;
  realpath?: (path: string) => string;
  readFile?: (path: string) => string;
}

export interface ParsedLaunchArgs {
  dir: string;
  addDirs: string[];
  model: string;
  task: string;
  worktree?: string;
  newWorkspace: boolean;
  trust: boolean;
  focus: boolean;
  dryRun: boolean;
  mux?: string;
  timeoutMs: number;
  pretty: boolean;
  help: boolean;
}

export interface ModelInfo {
  id: string;
  label: string;
}

export interface HerdrPaneSession {
  agent?: string;
  kind?: string;
  source?: string;
  value?: string;
}

export interface HerdrPane {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  cwd?: string;
  foreground_cwd?: string;
  agent?: string;
  agent_status?: string;
  agent_session?: HerdrPaneSession;
  focused?: boolean;
}

export interface HerdrWorkspace {
  workspace_id: string;
  label?: string;
  focused?: boolean;
}

export interface LaunchResult {
  pane: string | null;
  workspace: string | null;
  worktree: string | null;
  branch: string | null;
  model: string;
  handle: string | null;
  dry_run: boolean;
  dir?: string;
  add_dirs?: string[];
  workspace_action?: "create" | "reuse";
  workspace_label?: string;
  trust?: boolean;
  focus?: boolean;
  commands?: string[][];
  resume_attempts?: number;
}

export interface LaunchFailureError extends Error {
  partial?: LaunchResult;
}

function makeFailure(message: string, partial?: LaunchResult): LaunchFailureError {
  const err = new Error(message) as LaunchFailureError;
  if (partial) err.partial = partial;
  return err;
}

export function defaultCommandRunner(cmd: string[], options?: { cwd?: string }): CommandResult {
  try {
    const proc = Bun.spawnSync(cmd, { cwd: options?.cwd, stdout: "pipe", stderr: "pipe" });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

export function defaultLaunchEnv(): LaunchEnv {
  const homeDir = process.env.HOME ?? "";
  return {
    homeDir,
    cwd: process.cwd(),
    herdrSocketPath: process.env.HERDR_SOCKET_PATH,
    run: defaultCommandRunner,
    sleep: (ms) => Bun.sleep(ms),
    nowMs: () => Date.now(),
    exists: (p) => existsSync(p),
    isDir: (p) => {
      try {
        return statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    mkdir: (p) => {
      mkdirSync(p, { recursive: true });
    },
    realpath: (p) => realpathSync(p),
    readFile: (p) => readFileSync(p, "utf8"),
  };
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function stripAnsi(raw: string): string {
  return raw.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Resolve symlinks using the deepest existing ancestor so non-existent worktree targets stay guarded. */
export function canonicalizePath(targetPath: string, env: Pick<LaunchEnv, "exists" | "realpath">): string {
  const exists = env.exists ?? existsSync;
  const rp = env.realpath ?? realpathSync;
  const abs = resolve(targetPath);
  let cursor = abs;
  const suffix: string[] = [];

  while (!exists(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }

  let base = cursor;
  if (exists(cursor)) {
    try {
      base = rp(cursor);
    } catch {
      base = cursor;
    }
  }
  return suffix.length > 0 ? join(base, ...suffix) : base;
}

export function defaultTrustRoots(homeDir: string): string[] {
  return [join(homeDir, ".herdr", "worktrees")];
}

function expandHomeRoot(entry: string, homeDir: string): string {
  if (entry === "~") {
    throw new Error("Invalid trust_roots entry '~': refusing to trust the entire home directory");
  }
  if (entry.startsWith("~/")) {
    return join(homeDir, entry.slice(2));
  }
  return entry;
}

export function loadTrustRoots(
  homeDir: string,
  env: Pick<LaunchEnv, "configPath" | "exists" | "readFile" | "realpath"> = {},
): string[] {
  const exists = env.exists ?? existsSync;
  const readFile = env.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const configPath = env.configPath ?? join(homeDir, CHIEF_STAFF_CONFIG_REL);

  if (!exists(configPath)) {
    return defaultTrustRoots(homeDir);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(configPath));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in chief config '${configPath}': ${detail}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid chief config '${configPath}': expected a JSON object`);
  }

  const rawRoots = (parsed as Record<string, unknown>).trust_roots;
  if (rawRoots === undefined) {
    return defaultTrustRoots(homeDir);
  }
  if (!Array.isArray(rawRoots)) {
    throw new Error(`Invalid trust_roots in '${configPath}': expected an array of directory paths`);
  }

  const roots: string[] = [];
  const seen = new Set<string>();
  for (const item of rawRoots) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`Invalid trust_roots entry in '${configPath}': expected a non-empty string path`);
    }
    const expanded = expandHomeRoot(item.trim(), homeDir);
    if (!isAbsolute(expanded)) {
      throw new Error(`Invalid trust_roots entry '${item}' in '${configPath}': path must be absolute or start with '~/'`);
    }
    const normalized = canonicalizePath(expanded, env);
    if (normalized === "/") {
      throw new Error(`Invalid trust_roots entry '${item}' in '${configPath}': refusing filesystem root '/'`);
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    roots.push(normalized);
  }
  return roots;
}

export function allowedTrustRoots(
  homeDir: string,
  env: Pick<LaunchEnv, "configPath" | "exists" | "readFile" | "realpath"> = {},
): string[] {
  return loadTrustRoots(homeDir, env);
}

/** Returns true strictly when targetPath resides strictly inside one of trust_roots (never a root itself). */
export function isAllowedTrustPath(
  targetPath: string,
  homeDir: string,
  env: Pick<LaunchEnv, "configPath" | "exists" | "readFile" | "realpath"> = {},
  roots?: string[],
): boolean {
  const effectiveRoots = roots ?? allowedTrustRoots(homeDir, env);
  const candidate = canonicalizePath(targetPath, env);
  return effectiveRoots.some((root) => {
    const normalizedRoot = canonicalizePath(root, env);
    if (normalizedRoot === "/") return false;
    return candidate.startsWith(`${normalizedRoot}/`);
  });
}

export function assertTrustPathAllowed(
  label: string,
  targetPath: string,
  homeDir: string,
  env: Pick<LaunchEnv, "configPath" | "exists" | "readFile" | "realpath"> = {},
  roots?: string[],
): void {
  const effectiveRoots = roots ?? allowedTrustRoots(homeDir, env);
  if (!isAllowedTrustPath(targetPath, homeDir, env, effectiveRoots)) {
    const desc =
      effectiveRoots.length > 0
        ? effectiveRoots.map((r) => `${r}/*`).join(" or ")
        : "no trust_roots configured (empty list)";
    throw new Error(`--trust refused for ${label} '${targetPath}': allowed only under ${desc}`);
  }
}

export function validateBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("--worktree requires a non-empty branch name");
  if (trimmed.startsWith("-")) throw new Error(`Invalid branch name '${trimmed}': cannot start with '-'`);
  if (/[\s\x00-\x1F\x7F~^:?*[\\]/.test(trimmed)) {
    throw new Error(`Invalid branch name '${trimmed}': contains disallowed characters`);
  }
  if (trimmed.includes("..") || trimmed.includes("@{") || trimmed.endsWith("/") || trimmed.endsWith(".lock")) {
    throw new Error(`Invalid branch name '${trimmed}': fails git ref rules`);
  }
  return trimmed;
}

export function sanitizeBranchForWorktree(branch: string): string {
  const validated = validateBranchName(branch);
  const sanitized = validated
    .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!sanitized || sanitized === "." || sanitized === "..") {
    throw new Error(`Branch name '${branch}' sanitizes to an invalid directory name`);
  }
  return sanitized;
}

export function parseAgyModelsOutput(output: string): ModelInfo[] {
  const clean = stripAnsi(output);
  const seen = new Set<string>();
  const models: ModelInfo[] = [];

  for (const rawLine of clean.split(/\n/)) {
    const segments = rawLine.split("\r");
    const line = (segments[segments.length - 1] ?? "").trim();
    if (!line) continue;
    if (/^(fetching|usage:|error:|warning:|available)/i.test(line)) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1]!;
    const label = match[2]!.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

export function validateModelId(requested: string, env: LaunchEnv): ModelInfo[] {
  const trimmed = requested.trim();
  if (!trimmed) throw new Error("--model requires a non-empty model ID");

  const res = env.run(["agy", "models"]);
  if (res.exitCode !== 0) {
    const detail = stripAnsi(res.stderr || res.stdout).trim();
    throw new Error(`Failed to list live models via 'agy models' (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`);
  }
  const models = parseAgyModelsOutput(`${res.stdout}\n${res.stderr}`);
  if (models.length === 0) {
    throw new Error("Live 'agy models' returned no parseable model IDs");
  }
  if (!models.some((m) => m.id === trimmed)) {
    const validIds = models.map((m) => m.id).join(", ");
    throw new Error(`Unknown model '${trimmed}'. Valid model IDs from 'agy models': ${validIds}`);
  }
  return models;
}

export function detectMux(env: LaunchEnv, explicitMux?: string): string {
  if (explicitMux && explicitMux.trim()) return explicitMux.trim();
  if (env.herdrSocketPath) {
    const res = env.run(["herdr", "session", "list"]);
    if (res.exitCode === 0) {
      for (const line of res.stdout.split(/\r?\n/).slice(1)) {
        const parts = line.trim().split(/\s+/);
        const name = parts[0];
        const socket = parts[parts.length - 1];
        if (name && socket === env.herdrSocketPath) {
          return `herdr:${name}`;
        }
      }
    }
  }
  return DEFAULT_MUX;
}

export function resolveGitRepoInfo(dir: string, env: LaunchEnv): { topLevel: string; primaryRepo: string } | null {
  const topRes = env.run(["git", "-C", dir, "rev-parse", "--show-toplevel"]);
  if (topRes.exitCode !== 0) return null;
  const topLevel = topRes.stdout.trim();
  if (!topLevel) return null;

  const wtRes = env.run(["git", "-C", topLevel, "worktree", "list", "--porcelain"]);
  if (wtRes.exitCode === 0) {
    const firstLine = wtRes.stdout.split(/\r?\n/).find((l) => l.startsWith("worktree "));
    if (firstLine) {
      return { topLevel, primaryRepo: firstLine.slice("worktree ".length).trim() };
    }
  }
  return { topLevel, primaryRepo: topLevel };
}

export function findMatchingWorkspace(
  targetDir: string,
  isRepoTopLevel: boolean,
  panes: HerdrPane[],
  env: LaunchEnv,
): string | null {
  const target = canonicalizePath(targetDir, env);
  let nestedMatch: string | null = null;

  for (const pane of panes) {
    const paneDirRaw = pane.cwd ?? pane.foreground_cwd;
    if (!paneDirRaw) continue;
    const paneDir = canonicalizePath(paneDirRaw, env);
    if (paneDir === target) return pane.workspace_id;
    if (isRepoTopLevel && !nestedMatch && paneDir.startsWith(`${target}/`)) {
      nestedMatch = pane.workspace_id;
    }
  }
  return nestedMatch;
}

const TRUST_PROMPT_RE = /(trust\s+(this\s+)?(folder|directory|workspace)|do you trust)/i;
const TRUST_CHOICE_RE = /(yes|no|proceed|exit|trust|cancel|enter)/i;

export function classifyPaneReadiness(
  pane: HerdrPane | null,
  visibleText: string,
): "ready" | "trust_prompt" | "starting" {
  const clean = stripAnsi(visibleText);
  if (TRUST_PROMPT_RE.test(clean) && TRUST_CHOICE_RE.test(clean)) {
    return "trust_prompt";
  }
  if (pane?.agent === "agy") {
    if (pane.agent_status === "blocked") return "trust_prompt";
    if (pane.agent_status === "idle" || pane.agent_status === "done" || pane.agent_status === "waiting") {
      return "ready";
    }
  }
  if (clean.includes("ctx ") && /^>\s*$/m.test(clean)) {
    return "ready";
  }
  return "starting";
}

const HTTP_409_RE = /(?:(?:http(?:\/[\d.]+)?|status(?:\s+code)?|code|returned|error)[^\d\n]{0,12}409\b|\b409\s+conflict\b|"(?:status|code)"\s*:\s*409\b)/i;
const TERMINAL_RESUME_ERROR_RE =
  /(already\s+has\s+a\s+session|already\s+has\s+an?\s+open\s+task|already\s+running\s+a\s+task|not\s+a\s+trust\s+prompt|unknown\s+outcome|unconfirmed|copy\s+mode|draft|permission\s+denied|unauthorized|forbidden|only\s+from\s+your\s+own\s+pane|is\s+working\b|task\s+already\s+(?:sent|typed|open))/i;

export function isHttp409Conflict(output: string): boolean {
  return HTTP_409_RE.test(stripAnsi(output));
}

export function isTerminalResumeError(output: string): boolean {
  return TERMINAL_RESUME_ERROR_RE.test(stripAnsi(output));
}

interface RawTaskRecord {
  id?: string;
  handle?: string;
  paneId?: string;
  mux?: string;
  state?: string;
  startedAt?: number;
}

interface RawAgentRecord {
  mux?: string;
  paneId?: string;
  sessionId?: string | null;
  status?: string;
}

function taskMatchesPane(task: RawTaskRecord, paneId: string, handle: string, mux: string): boolean {
  if (task.handle === handle) return true;
  if (task.handle === `antigravity@${paneId}` || task.handle === `agy@${paneId}`) return true;
  if (task.paneId === paneId && (!task.mux || task.mux === mux)) return true;
  return false;
}

export function hasExistingTaskForPane(
  rawJson: string,
  paneId: string,
  handle: string,
  mux: string,
  sinceEpochSec: number,
): { valid: boolean; found: boolean; reason?: string } {
  const parsed = safeJson<{ open?: RawTaskRecord[]; ended?: RawTaskRecord[] }>(rawJson);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.open)) {
    return { valid: false, found: false, reason: "moshi-hook chief tasks --json returned unparseable output" };
  }
  for (const task of parsed.open) {
    if (task && taskMatchesPane(task, paneId, handle, mux)) {
      return {
        valid: true,
        found: true,
        reason: `open task ${task.id ?? "(unknown)"} already exists for ${handle}`,
      };
    }
  }
  if (Array.isArray(parsed.ended)) {
    for (const task of parsed.ended) {
      if (
        task &&
        taskMatchesPane(task, paneId, handle, mux) &&
        typeof task.startedAt === "number" &&
        task.startedAt >= sinceEpochSec
      ) {
        return {
          valid: true,
          found: true,
          reason: `task ${task.id ?? "(unknown)"} already started and ended (${task.state ?? "ended"}) during this launch`,
        };
      }
    }
  }
  return { valid: true, found: false };
}

export function checkAgentStateForRetry(
  rawJson: string,
  paneId: string,
  mux: string,
  baselineSessionId: string | null,
  trustAllowed: boolean,
): { safe: boolean; reason?: string } {
  const parsed = safeJson<{ local?: { items?: RawAgentRecord[] } }>(rawJson);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.local?.items)) {
    return { safe: false, reason: "moshi-hook chief agents --json returned unparseable output" };
  }
  const match = parsed.local.items.find(
    (item) => item && item.paneId === paneId && (!item.mux || item.mux === mux),
  );
  if (!match) {
    // Sessionless panes transitioning out of startup may not yet appear in agents --json.
    return { safe: true };
  }
  if (match.status === "working" || match.status === "done") {
    return { safe: false, reason: `agent in pane ${paneId} already has status '${match.status}'` };
  }
  if (match.status === "blocked" && !trustAllowed) {
    return { safe: false, reason: `agent in pane ${paneId} is blocked without --trust` };
  }
  if (typeof match.sessionId === "string" && match.sessionId.trim() && match.sessionId !== baselineSessionId) {
    return { safe: false, reason: `agent in pane ${paneId} already acquired session '${match.sessionId}'` };
  }
  return { safe: true };
}

export function parseLaunchArgs(argv: string[]): ParsedLaunchArgs {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      dir: { type: "string" },
      "add-dir": { type: "string", multiple: true },
      model: { type: "string" },
      task: { type: "string" },
      worktree: { type: "string" },
      "new-workspace": { type: "boolean", default: false },
      trust: { type: "boolean", default: false },
      focus: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      mux: { type: "string" },
      "timeout-ms": { type: "string" },
      pretty: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    return {
      dir: "",
      addDirs: [],
      model: "",
      task: "",
      newWorkspace: false,
      trust: false,
      focus: false,
      dryRun: false,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      pretty: false,
      help: true,
    };
  }

  const dir = values.dir?.trim() ?? "";
  const model = values.model?.trim() ?? "";
  const task = values.task?.trim() ?? "";
  if (!dir) throw new Error("Missing required flag --dir <path>");
  if (!model) throw new Error("Missing required flag --model <id>");
  if (!task) throw new Error("Missing required flag --task <text>");

  const addDirs: string[] = [];
  for (const raw of values["add-dir"] ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error("--add-dir requires a non-empty directory path");
    }
    addDirs.push(trimmed);
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values["timeout-ms"] !== undefined) {
    if (!/^\d+$/.test(values["timeout-ms"])) {
      throw new Error(`Invalid --timeout-ms '${values["timeout-ms"]}': expected positive integer`);
    }
    timeoutMs = Number.parseInt(values["timeout-ms"], 10);
    if (timeoutMs <= 0) {
      throw new Error(`Invalid --timeout-ms '${values["timeout-ms"]}': must be > 0`);
    }
  }

  return {
    dir,
    addDirs,
    model,
    task,
    worktree: values.worktree,
    newWorkspace: Boolean(values["new-workspace"]),
    trust: Boolean(values.trust),
    focus: Boolean(values.focus),
    dryRun: Boolean(values["dry-run"]),
    mux: values.mux,
    timeoutMs,
    pretty: Boolean(values.pretty),
    help: false,
  };
}

export async function launchStaffAgent(
  args: ParsedLaunchArgs,
  env: LaunchEnv,
  opts: { pollIntervalMs?: number } = {},
): Promise<LaunchResult> {
  const exists = env.exists ?? existsSync;
  const isDir = env.isDir ?? ((p: string) => statSync(p).isDirectory());
  const mkdir = env.mkdir ?? ((p: string) => mkdirSync(p, { recursive: true }));
  const sleep = env.sleep ?? ((ms: number) => Bun.sleep(ms));
  const nowMs = env.nowMs ?? (() => Date.now());
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const targetDir = resolve(env.cwd, args.dir);
  if (!exists(targetDir) || !isDir(targetDir)) {
    throw new Error(`Directory does not exist or is not a directory: ${targetDir}`);
  }

  const resolvedAddDirs: string[] = [];
  const seenAddDirs = new Set<string>();
  for (const rawAddDir of args.addDirs) {
    const trimmed = rawAddDir.trim();
    if (!trimmed) {
      throw new Error("--add-dir requires a non-empty directory path");
    }
    const candidate = resolve(env.cwd, trimmed);
    if (!exists(candidate) || !isDir(candidate)) {
      throw new Error(`--add-dir directory does not exist or is not a directory: ${candidate}`);
    }
    const canonical = canonicalizePath(candidate, env);
    if (seenAddDirs.has(canonical)) continue;
    seenAddDirs.add(canonical);
    resolvedAddDirs.push(canonical);
  }

  // Validate requested model against live `agy models`.
  const model = args.model.trim();
  validateModelId(model, env);

  // Resolve git / worktree plan.
  const gitInfo = resolveGitRepoInfo(targetDir, env);
  let branch: string | null = null;
  let worktreePath: string | null = null;
  let sanitizedBranch: string | null = null;
  let effectiveDir = canonicalizePath(targetDir, env);

  if (args.worktree !== undefined) {
    branch = validateBranchName(args.worktree);
    sanitizedBranch = sanitizeBranchForWorktree(branch);
    if (!gitInfo) {
      throw new Error(`--worktree requires --dir inside a git repository: ${targetDir}`);
    }
    const repoName = basename(canonicalizePath(gitInfo.primaryRepo, env));
    worktreePath = join(env.homeDir, ".herdr", "worktrees", repoName, sanitizedBranch);
    effectiveDir = worktreePath;

    if (exists(worktreePath)) {
      throw new Error(`Worktree path already exists: ${worktreePath}`);
    }
    const branchCheck = env.run([
      "git",
      "-C",
      gitInfo.primaryRepo,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (branchCheck.exitCode === 0) {
      throw new Error(`Branch '${branch}' already exists in ${gitInfo.primaryRepo}`);
    }
  }

  // Enforce trust_roots boundary strictly before any mutation.
  if (args.trust) {
    const trustRoots = loadTrustRoots(env.homeDir, env);
    assertTrustPathAllowed("dir", targetDir, env.homeDir, env, trustRoots);
    assertTrustPathAllowed("effective launch dir", effectiveDir, env.homeDir, env, trustRoots);
    for (const addDir of resolvedAddDirs) {
      assertTrustPathAllowed("add-dir", addDir, env.homeDir, env, trustRoots);
    }
  }

  const mux = detectMux(env, args.mux);
  const focusFlag = args.focus ? "--focus" : "--no-focus";
  const shouldCreateNewWorkspace = args.newWorkspace || worktreePath !== null;
  let matchedWorkspace: string | null = null;

  if (!shouldCreateNewWorkspace) {
    const paneListRes = env.run(["herdr", "pane", "list"]);
    if (paneListRes.exitCode === 0) {
      const panes = safeJson<{ result?: { panes?: HerdrPane[] } }>(paneListRes.stdout)?.result?.panes ?? [];
      const isRepoTopLevel =
        gitInfo !== null && canonicalizePath(gitInfo.topLevel, env) === canonicalizePath(targetDir, env);
      matchedWorkspace = findMatchingWorkspace(targetDir, isRepoTopLevel, panes, env);
    } else if (!args.dryRun) {
      throw new Error(`Failed to list Herdr panes (exit ${paneListRes.exitCode}): ${paneListRes.stderr.trim()}`);
    }
  }

  const workspaceAction: "create" | "reuse" = matchedWorkspace ? "reuse" : "create";
  const workspaceLabel = sanitizedBranch ?? basename(effectiveDir);
  const addDirFlags = resolvedAddDirs.map((d) => `--add-dir ${shellQuote(d)}`).join(" ");
  const agyCmd = addDirFlags
    ? `agy --model ${shellQuote(model)} ${addDirFlags}`
    : `agy --model ${shellQuote(model)}`;

  const plannedCommands: string[][] = [];
  if (worktreePath && branch && gitInfo) {
    plannedCommands.push(["git", "-C", gitInfo.primaryRepo, "worktree", "add", "-b", branch, worktreePath]);
  }
  if (workspaceAction === "create") {
    plannedCommands.push(["herdr", "workspace", "create", "--cwd", effectiveDir, "--label", workspaceLabel, focusFlag]);
  } else {
    plannedCommands.push(["herdr", "tab", "create", "--workspace", matchedWorkspace!, "--cwd", effectiveDir, focusFlag]);
  }
  plannedCommands.push(["herdr", "pane", "run", "<pane>", agyCmd]);
  const resumeCmd = ["moshi-hook", "chief", "launch", "--resume", `${mux}#<pane>`, args.task];
  if (args.trust) resumeCmd.push("--trust");
  if (args.focus) resumeCmd.push("--focus");
  plannedCommands.push(resumeCmd);

  if (args.dryRun) {
    return {
      pane: null,
      workspace: matchedWorkspace,
      worktree: worktreePath,
      branch,
      model,
      handle: null,
      dry_run: true,
      dir: effectiveDir,
      ...(resolvedAddDirs.length > 0 ? { add_dirs: resolvedAddDirs } : {}),
      workspace_action: workspaceAction,
      ...(workspaceAction === "create" ? { workspace_label: workspaceLabel } : {}),
      trust: args.trust,
      focus: args.focus,
      commands: plannedCommands,
    };
  }

  // Execute: (1) create worktree if requested.
  if (worktreePath && branch && gitInfo) {
    mkdir(dirname(worktreePath));
    const wtRes = env.run(["git", "-C", gitInfo.primaryRepo, "worktree", "add", "-b", branch, worktreePath]);
    if (wtRes.exitCode !== 0) {
      throw makeFailure(
        `git worktree add failed (exit ${wtRes.exitCode}): ${wtRes.stderr.trim() || wtRes.stdout.trim()}`,
        { pane: null, workspace: null, worktree: null, branch, model, handle: null, dry_run: false },
      );
    }
  }

  // (2) Create workspace or tab via official herdr CLI.
  let workspaceId: string | null = matchedWorkspace;
  let paneId: string | null = null;
  if (workspaceAction === "create") {
    const createRes = env.run([
      "herdr",
      "workspace",
      "create",
      "--cwd",
      effectiveDir,
      "--label",
      workspaceLabel,
      focusFlag,
    ]);
    if (createRes.exitCode !== 0) {
      throw makeFailure(
        `herdr workspace create failed (exit ${createRes.exitCode}): ${createRes.stderr.trim()}`,
        { pane: null, workspace: null, worktree: worktreePath, branch, model, handle: null, dry_run: false },
      );
    }
    const parsed = safeJson<{
      result?: { workspace?: HerdrWorkspace; root_pane?: { pane_id?: string } };
    }>(createRes.stdout);
    workspaceId = parsed?.result?.workspace?.workspace_id ?? null;
    paneId = parsed?.result?.root_pane?.pane_id ?? null;
    if (!workspaceId || !paneId) {
      throw makeFailure("herdr workspace create returned unexpected JSON without workspace_id/root_pane.pane_id", {
        pane: paneId,
        workspace: workspaceId,
        worktree: worktreePath,
        branch,
        model,
        handle: null,
        dry_run: false,
      });
    }
  } else {
    const tabRes = env.run([
      "herdr",
      "tab",
      "create",
      "--workspace",
      matchedWorkspace!,
      "--cwd",
      effectiveDir,
      focusFlag,
    ]);
    if (tabRes.exitCode !== 0) {
      throw makeFailure(`herdr tab create failed (exit ${tabRes.exitCode}): ${tabRes.stderr.trim()}`, {
        pane: null,
        workspace: matchedWorkspace,
        worktree: worktreePath,
        branch,
        model,
        handle: null,
        dry_run: false,
      });
    }
    const parsed = safeJson<{
      result?: { root_pane?: { pane_id?: string } };
    }>(tabRes.stdout);
    paneId = parsed?.result?.root_pane?.pane_id ?? null;
    if (!paneId) {
      throw makeFailure("herdr tab create returned unexpected JSON without root_pane.pane_id", {
        pane: null,
        workspace: matchedWorkspace,
        worktree: worktreePath,
        branch,
        model,
        handle: null,
        dry_run: false,
      });
    }
  }

  const handle = `${mux}#${paneId}`;
  const partial: LaunchResult = {
    pane: paneId,
    workspace: workspaceId,
    worktree: worktreePath,
    branch,
    model,
    handle,
    dry_run: false,
    ...(resolvedAddDirs.length > 0 ? { add_dirs: resolvedAddDirs } : {}),
  };

  // (3) Launch agy pinned to requested model (and optional --add-dir flags) in the new pane.
  const runRes = env.run(["herdr", "pane", "run", paneId, agyCmd]);
  if (runRes.exitCode !== 0) {
    throw makeFailure(`herdr pane run failed (exit ${runRes.exitCode}): ${runRes.stderr.trim()}`, partial);
  }

  // (4) Wait until agy appears ready or at a folder trust prompt.
  const deadline = nowMs() + args.timeoutMs;
  let state: "ready" | "trust_prompt" | "starting" = "starting";
  let lastPaneInfo: HerdrPane | null = null;
  while (nowMs() <= deadline) {
    const getRes = env.run(["herdr", "pane", "get", paneId]);
    lastPaneInfo =
      getRes.exitCode === 0
        ? safeJson<{ result?: { pane?: HerdrPane } }>(getRes.stdout)?.result?.pane ?? null
        : null;
    const readRes = env.run(["herdr", "pane", "read", paneId, "--source", "visible"]);
    const visible = readRes.exitCode === 0 ? readRes.stdout : "";
    state = classifyPaneReadiness(lastPaneInfo, visible);
    if (state === "ready" || state === "trust_prompt") break;
    await sleep(pollIntervalMs);
  }

  if (state === "starting") {
    throw makeFailure(
      `Timed out after ${args.timeoutMs}ms waiting for agy in pane ${paneId} (handle ${handle})`,
      partial,
    );
  }

  if (state === "trust_prompt" && !args.trust) {
    throw makeFailure(
      `agy stopped at folder trust prompt in pane ${paneId} without --trust; task was not sent. After approving in that pane, run: moshi-hook chief launch --resume ${handle} <task>`,
      partial,
    );
  }

  // (5) Hand off task via official moshi-hook chief launch --resume so Moshi tracks it.
  // When --trust is set, pass --trust through so moshi-hook safely validates and answers only AGY's trust prompt.
  // On transient HTTP 409 conflicts during agy startup / trust-prompt transitions, run bounded fail-closed
  // retries after verifying no task or session started (preventing double-sends or trust bypasses).
  const finalResumeCmd = ["moshi-hook", "chief", "launch", "--resume", handle, args.task];
  if (args.trust) finalResumeCmd.push("--trust");
  if (args.focus) finalResumeCmd.push("--focus");

  const baselineAgentSession = lastPaneInfo?.agent_session?.value ?? null;
  const resumeStartedAtSec = Math.floor(nowMs() / 1000) - 1;
  let attempts = 1;
  let handoffRes = env.run(finalResumeCmd);

  if (handoffRes.exitCode !== 0) {
    let lastDetail = stripAnsi(handoffRes.stderr || handoffRes.stdout).trim();
    if (!isHttp409Conflict(lastDetail) || isTerminalResumeError(lastDetail)) {
      throw makeFailure(
        `moshi-hook chief launch --resume failed (exit ${handoffRes.exitCode})${lastDetail ? `: ${lastDetail}` : ""}`,
        { ...partial, resume_attempts: attempts },
      );
    }

    let retryIndex = 0;
    while (retryIndex < MAX_RESUME_409_RETRIES) {
      retryIndex += 1;
      const delayMs = Math.min(RESUME_RETRY_BASE_MS * retryIndex, RESUME_RETRY_MAX_MS);
      if (nowMs() + delayMs > deadline) {
        throw makeFailure(
          `moshi-hook chief launch --resume hit HTTP 409 and retry budget exceeded timeout (${args.timeoutMs}ms) after ${attempts} attempt(s)${lastDetail ? `: ${lastDetail}` : ""}`,
          { ...partial, resume_attempts: attempts },
        );
      }

      await sleep(delayMs);

      // Fail-closed verification: never retry unless tasks, agents, and Herdr confirm no task/session started.
      const tasksRes = env.run(["moshi-hook", "chief", "tasks", "--json"]);
      if (tasksRes.exitCode !== 0) {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: unable to verify tasks state (exit ${tasksRes.exitCode}). Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }
      const taskCheck = hasExistingTaskForPane(tasksRes.stdout, paneId, handle, mux, resumeStartedAtSec);
      if (!taskCheck.valid || taskCheck.found) {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: ${taskCheck.reason}. Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }

      const agentsRes = env.run(["moshi-hook", "chief", "agents", "--json"]);
      if (agentsRes.exitCode !== 0) {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: unable to verify agents state (exit ${agentsRes.exitCode}). Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }
      const agentCheck = checkAgentStateForRetry(
        agentsRes.stdout,
        paneId,
        mux,
        baselineAgentSession,
        args.trust,
      );
      if (!agentCheck.safe) {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: ${agentCheck.reason}. Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }

      const getRes = env.run(["herdr", "pane", "get", paneId]);
      if (getRes.exitCode !== 0) {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: herdr pane get failed (exit ${getRes.exitCode}). Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }
      const paneNow = safeJson<{ result?: { pane?: HerdrPane } }>(getRes.stdout)?.result?.pane ?? null;
      if (paneNow?.agent_status === "working") {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: pane is already working. Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }
      const currentSession = paneNow?.agent_session?.value ?? null;
      if (currentSession && currentSession !== baselineAgentSession) {
        throw makeFailure(
          `Aborting HTTP 409 retry in pane ${paneId}: pane already acquired session '${currentSession}'. Original error: ${lastDetail}`,
          { ...partial, resume_attempts: attempts },
        );
      }

      const readRes = env.run(["herdr", "pane", "read", paneId, "--source", "visible"]);
      const visible = readRes.exitCode === 0 ? readRes.stdout : "";
      const currentState = classifyPaneReadiness(paneNow, visible);
      if (currentState === "trust_prompt" && !args.trust) {
        throw makeFailure(
          `agy stopped at folder trust prompt in pane ${paneId} without --trust; task was not sent. After approving in that pane, run: moshi-hook chief launch --resume ${handle} <task>`,
          { ...partial, resume_attempts: attempts },
        );
      }

      attempts += 1;
      handoffRes = env.run(finalResumeCmd);
      if (handoffRes.exitCode === 0) {
        return attempts > 1 ? { ...partial, resume_attempts: attempts } : partial;
      }
      lastDetail = stripAnsi(handoffRes.stderr || handoffRes.stdout).trim();
      if (!isHttp409Conflict(lastDetail) || isTerminalResumeError(lastDetail)) {
        throw makeFailure(
          `moshi-hook chief launch --resume failed (exit ${handoffRes.exitCode})${lastDetail ? `: ${lastDetail}` : ""}`,
          { ...partial, resume_attempts: attempts },
        );
      }
    }

    throw makeFailure(
      `moshi-hook chief launch --resume failed after ${attempts} attempt(s) with persistent HTTP 409${lastDetail ? `: ${lastDetail}` : ""}`,
      { ...partial, resume_attempts: attempts },
    );
  }

  return partial;
}

function usage(): string {
  return [
    "Usage: mise x bun -- bun --no-env-file scripts/launch.ts --dir <path> --model <id> --task <text> [flags]",
    "",
    "Flags:",
    "  --dir <path>           Target project/repo directory (required)",
    "  --add-dir <path>       Additional directory added to the agy workspace (repeatable)",
    "  --model <id>           Model ID validated against live 'agy models' (required)",
    "  --task <text>          Initial task prompt handed to moshi-hook (required)",
    "  --worktree <branch>    Create git worktree at ~/.herdr/worktrees/<repo>/<sanitized-branch>",
    "  --new-workspace        Create a new Herdr workspace even if one is open on --dir",
    "  --trust                Allow trust prompt handoff (strictly under trust_roots from chief-staff.json; default: [~/.herdr/worktrees])",
    "  --focus                Move user view to the new tab/workspace (default: false)",
    "  --dry-run              Validate and print exact JSON plan without mutating state",
    "  --mux <name>           Override multiplexer prefix (default: detected from HERDR_SOCKET_PATH or herdr:default)",
    "  --timeout-ms <ms>      Timeout waiting for agy readiness / retries (default: 45000)",
    "  --pretty               Pretty-print JSON output",
    "  -h, --help             Show this help",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const parsed = parseLaunchArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(usage());
      process.exit(0);
    }
    const result = await launchStaffAgent(parsed, defaultLaunchEnv());
    console.log(JSON.stringify(result, null, parsed.pretty ? 2 : 0));
  } catch (error) {
    const err = error as LaunchFailureError;
    if (err.partial) {
      console.log(JSON.stringify({ ...err.partial, error: err.message }, null, 0));
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
