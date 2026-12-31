import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix } from "node:path";
import { parseArgs } from "node:util";

export interface AgyHistoryConfig {
  older_than: string;
  keep_recent: number;
}

export interface StaffConfig {
  idle: string;
  target_ref: string;
  keep_handles: string[];
  keep_projects: string[];
  keep_branches: string[];
  rotate_mb: { agy: number; omp: number };
  agy_history: AgyHistoryConfig | null;
  trust_roots: string[];
}

export const DEFAULT_CONFIG: StaffConfig = {
  idle: "30m",
  target_ref: "origin/main",
  keep_handles: [],
  keep_projects: [],
  keep_branches: [],
  rotate_mb: { agy: 25, omp: 20 },
  agy_history: { older_than: "7d", keep_recent: 20 },
  trust_roots: ["~/.herdr/worktrees"],
};

const ALLOWED_TOP_KEYS = new Set([
  "idle",
  "target_ref",
  "keep_handles",
  "keep_projects",
  "keep_branches",
  "rotate_mb",
  "agy_history",
  "trust_roots",
]);
const ALLOWED_ROTATE_KEYS = new Set(["agy", "omp"]);
const ALLOWED_AGY_HISTORY_KEYS = new Set(["older_than", "keep_recent"]);
const IDLE_DURATION_RE = /^\d+[smhd]$/;
const AGY_DURATION_RE = /^\d+[smhdw]$/;
const REQUIRED_TOOLS = ["mise", "bun", "moshi-hook", "herdr", "git"] as const;
const OPTIONAL_TOOLS = ["gh", "tmux"] as const;

export type ToolChecker = (tool: string) => boolean;

export interface SetupOptions {
  configPath?: string;
  dryRun?: boolean;
  checkTool?: ToolChecker;
}

export interface SetupReport {
  dry_run: boolean;
  ready: boolean;
  tools: {
    required: Record<string, boolean>;
    optional: Record<string, boolean>;
    missing_required: string[];
  };
  config: {
    path: string;
    status: "exists" | "created" | "would_create";
    existing_keys?: string[];
  };
}

export interface ShowConfigReport {
  path: string;
  exists: boolean;
  config: StaffConfig;
  summary: string[];
}

export interface FieldDiff {
  before: unknown;
  after: unknown;
}

export interface UpdateConfigOptions {
  configPath?: string;
  patch: Record<string, unknown>;
  merge?: boolean;
  dryRun?: boolean;
}

export interface UpdateConfigReport {
  dry_run: boolean;
  path: string;
  status: "updated" | "unchanged" | "would_update";
  merged: boolean;
  config: StaffConfig;
  diff: Record<string, FieldDiff>;
}

const cloneDefaultConfig = (): StaffConfig => ({
  idle: DEFAULT_CONFIG.idle,
  target_ref: DEFAULT_CONFIG.target_ref,
  keep_handles: [],
  keep_projects: [],
  keep_branches: [],
  rotate_mb: { ...DEFAULT_CONFIG.rotate_mb },
  agy_history: DEFAULT_CONFIG.agy_history ? { ...DEFAULT_CONFIG.agy_history } : null,
  trust_roots: [...DEFAULT_CONFIG.trust_roots],
});

const resolveConfigPath = (configPath?: string): string =>
  configPath ?? join(process.env.HOME ?? "", ".moshi", "chief", "chief-staff.json");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

function readNormalizedConfig(configPath: string): { exists: boolean; config: StaffConfig; existingKeys?: string[] } {
  if (!existsSync(configPath)) return { exists: false, config: cloneDefaultConfig() };
  const raw = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`invalid JSON in ${configPath}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`config in ${configPath} must be a JSON object`);
  }
  const base = cloneDefaultConfig();
  const existingKeys = Object.keys(parsed);
  if (typeof parsed.idle === "string" && parsed.idle.trim()) base.idle = parsed.idle.trim();
  if (typeof parsed.target_ref === "string" && parsed.target_ref.trim()) base.target_ref = parsed.target_ref.trim();
  if (Array.isArray(parsed.keep_handles)) {
    base.keep_handles = parsed.keep_handles.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  }
  if (Array.isArray(parsed.keep_projects)) {
    base.keep_projects = parsed.keep_projects.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  }
  if (Array.isArray(parsed.keep_branches)) {
    base.keep_branches = parsed.keep_branches.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  }
  if (isPlainObject(parsed.rotate_mb)) {
    if (typeof parsed.rotate_mb.agy === "number" && Number.isFinite(parsed.rotate_mb.agy) && parsed.rotate_mb.agy > 0) {
      base.rotate_mb.agy = parsed.rotate_mb.agy;
    }
    if (typeof parsed.rotate_mb.omp === "number" && Number.isFinite(parsed.rotate_mb.omp) && parsed.rotate_mb.omp > 0) {
      base.rotate_mb.omp = parsed.rotate_mb.omp;
    }
  }
  if (parsed.agy_history === null || parsed.agy_history === false) {
    base.agy_history = null;
  } else if (isPlainObject(parsed.agy_history)) {
    const ah = cloneDefaultConfig().agy_history!;
    if (typeof parsed.agy_history.older_than === "string" && AGY_DURATION_RE.test(parsed.agy_history.older_than.trim())) {
      ah.older_than = parsed.agy_history.older_than.trim();
    }
    if (
      typeof parsed.agy_history.keep_recent === "number" &&
      Number.isInteger(parsed.agy_history.keep_recent) &&
      parsed.agy_history.keep_recent >= 0
    ) {
      ah.keep_recent = parsed.agy_history.keep_recent;
    }
    base.agy_history = ah;
  }
  if (Array.isArray(parsed.trust_roots)) {
    const roots: string[] = [];
    for (const v of parsed.trust_roots) {
      if (typeof v !== "string") continue;
      const trimmed = v.trim();
      if (trimmed.length > 0 && !roots.includes(trimmed)) roots.push(trimmed);
    }
    base.trust_roots = roots;
  }
  return { exists: true, config: base, existingKeys };
}

function validateStringList(key: string, value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of non-empty strings`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${key} entries must be non-empty strings`);
    }
    const trimmed = item.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

const HOME_SENTINEL = "/__home__";

function validateTrustRoots(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("trust_roots must be an array of safe directory path prefixes");
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error("trust_roots entries must be non-empty strings");
    }
    const trimmed = item.trim();
    if (trimmed === "~") {
      throw new Error("trust_roots entry '~' is not allowed (refusing to trust the entire home directory)");
    }
    if (trimmed.startsWith("~/")) {
      const rel = trimmed.slice(2);
      const normalized = posix.resolve(HOME_SENTINEL, rel);
      if (normalized === "/" || normalized === HOME_SENTINEL || !normalized.startsWith(`${HOME_SENTINEL}/`)) {
        throw new Error(`trust_roots entry '${trimmed}' must resolve inside the home directory (not '~' or '/')`);
      }
    } else {
      if (!isAbsolute(trimmed)) {
        throw new Error(`trust_roots entry '${trimmed}' must be an absolute path or start with '~/'`);
      }
      if (posix.resolve(trimmed) === "/") {
        throw new Error(`trust_roots entry '${trimmed}' is not allowed (refusing filesystem root '/')`);
      }
    }
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function validatePositiveNumber(key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} must be a positive finite number`);
  }
  return value;
}

function validatePatch(patch: unknown): Partial<StaffConfig> {
  if (!isPlainObject(patch)) throw new Error("update patch must be a JSON object");
  const validated: Partial<StaffConfig> = {};

  for (const [key, value] of Object.entries(patch)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new Error(`unknown key '${key}' in config patch`);
    }
    if (key === "idle") {
      if (typeof value !== "string" || !IDLE_DURATION_RE.test(value.trim())) {
        throw new Error("idle must be a duration string matching ^\\d+[smhd]$ (e.g. 30m, 2h)");
      }
      validated.idle = value.trim();
    } else if (key === "target_ref") {
      if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value.trim())) {
        throw new Error("target_ref must be a non-empty git ref without whitespace");
      }
      validated.target_ref = value.trim();
    } else if (key === "keep_handles" || key === "keep_projects" || key === "keep_branches") {
      validated[key] = validateStringList(key, value);
    } else if (key === "trust_roots") {
      validated.trust_roots = validateTrustRoots(value);
    } else if (key === "rotate_mb") {
      if (!isPlainObject(value)) throw new Error("rotate_mb must be an object with agy/omp numbers");
      const nextRot: Partial<StaffConfig["rotate_mb"]> = {};
      for (const [rotKey, rotVal] of Object.entries(value)) {
        if (!ALLOWED_ROTATE_KEYS.has(rotKey)) {
          throw new Error(`unknown key 'rotate_mb.${rotKey}' in config patch`);
        }
        nextRot[rotKey as "agy" | "omp"] = validatePositiveNumber(`rotate_mb.${rotKey}`, rotVal);
      }
      validated.rotate_mb = nextRot as StaffConfig["rotate_mb"];
    } else if (key === "agy_history") {
      if (value === null || value === false) {
        validated.agy_history = null;
      } else {
        if (!isPlainObject(value)) {
          throw new Error("agy_history must be an object with older_than/keep_recent, null, or false");
        }
        const nextAh: Partial<AgyHistoryConfig> = {};
        for (const [ahKey, ahVal] of Object.entries(value)) {
          if (!ALLOWED_AGY_HISTORY_KEYS.has(ahKey)) {
            throw new Error(`unknown key 'agy_history.${ahKey}' in config patch`);
          }
          if (ahKey === "older_than") {
            if (typeof ahVal !== "string" || !AGY_DURATION_RE.test(ahVal.trim())) {
              throw new Error("agy_history.older_than must be a duration string matching ^\\d+[smhdw]$ (e.g. 24h, 7d, 2w)");
            }
            nextAh.older_than = ahVal.trim();
          } else if (ahKey === "keep_recent") {
            if (typeof ahVal !== "number" || !Number.isInteger(ahVal) || ahVal < 0) {
              throw new Error("agy_history.keep_recent must be a non-negative integer");
            }
            nextAh.keep_recent = ahVal;
          }
        }
        validated.agy_history = nextAh as AgyHistoryConfig;
      }
    }
  }
  return validated;
}

function mergeStringLists(current: string[], incoming: string[], merge: boolean): string[] {
  if (!merge) return [...incoming];
  const out = [...current];
  for (const item of incoming) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

const sameStringArray = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

function formatSummaryLines(config: StaffConfig): string[] {
  const list = (items: string[]) => (items.length ? items.join(", ") : "(none)");
  const agyHistorySummary = config.agy_history
    ? `older_than=${config.agy_history.older_than}, keep_recent=${config.agy_history.keep_recent}`
    : "disabled";
  return [
    `idle: ${config.idle}`,
    `target_ref: ${config.target_ref}`,
    `keep_handles: ${list(config.keep_handles)}`,
    `keep_projects: ${list(config.keep_projects)}`,
    `keep_branches: ${list(config.keep_branches)}`,
    `rotate_mb: agy=${config.rotate_mb.agy}MB, omp=${config.rotate_mb.omp}MB`,
    `agy_history: ${agyHistorySummary}`,
    `trust_roots: ${list(config.trust_roots)}`,
  ];
}

export function defaultToolChecker(tool: string): boolean {
  try {
    return typeof Bun.which(tool) === "string";
  } catch {
    return false;
  }
}

export function runSetup(options: SetupOptions = {}): SetupReport {
  const configPath = resolveConfigPath(options.configPath);
  const dryRun = Boolean(options.dryRun);
  const check = options.checkTool ?? defaultToolChecker;

  const required: Record<string, boolean> = {};
  const missingRequired: string[] = [];
  for (const tool of REQUIRED_TOOLS) {
    const present = check(tool);
    required[tool] = present;
    if (!present) missingRequired.push(tool);
  }

  const optional: Record<string, boolean> = {};
  for (const tool of OPTIONAL_TOOLS) {
    optional[tool] = check(tool);
  }

  let status: SetupReport["config"]["status"];
  let existingKeys: string[] | undefined;
  if (existsSync(configPath)) {
    status = "exists";
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (isPlainObject(parsed)) existingKeys = Object.keys(parsed);
    } catch {
      existingKeys = [];
    }
  } else if (dryRun) {
    status = "would_create";
  } else {
    writeFileAtomic(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
    status = "created";
  }

  return {
    dry_run: dryRun,
    ready: missingRequired.length === 0,
    tools: { required, optional, missing_required: missingRequired },
    config: { path: configPath, status, ...(existingKeys ? { existing_keys: existingKeys } : {}) },
  };
}

export function showConfig(options: { configPath?: string } = {}): ShowConfigReport {
  const configPath = resolveConfigPath(options.configPath);
  const { exists, config } = readNormalizedConfig(configPath);
  return { path: configPath, exists, config, summary: formatSummaryLines(config) };
}

export function updateConfig(options: UpdateConfigOptions): UpdateConfigReport {
  const configPath = resolveConfigPath(options.configPath);
  const merge = Boolean(options.merge);
  const dryRun = Boolean(options.dryRun);
  const validated = validatePatch(options.patch);
  const { config: current } = readNormalizedConfig(configPath);

  const hasAgyHistoryPatch = Object.prototype.hasOwnProperty.call(options.patch, "agy_history");
  let nextAgyHistory: AgyHistoryConfig | null = current.agy_history ? { ...current.agy_history } : null;
  if (hasAgyHistoryPatch) {
    if (validated.agy_history === null) {
      nextAgyHistory = null;
    } else if (validated.agy_history) {
      const fallback = current.agy_history ?? DEFAULT_CONFIG.agy_history!;
      nextAgyHistory = {
        older_than: validated.agy_history.older_than ?? fallback.older_than,
        keep_recent: validated.agy_history.keep_recent ?? fallback.keep_recent,
      };
    }
  }

  const next: StaffConfig = {
    idle: validated.idle ?? current.idle,
    target_ref: validated.target_ref ?? current.target_ref,
    keep_handles: validated.keep_handles
      ? mergeStringLists(current.keep_handles, validated.keep_handles, merge)
      : [...current.keep_handles],
    keep_projects: validated.keep_projects
      ? mergeStringLists(current.keep_projects, validated.keep_projects, merge)
      : [...current.keep_projects],
    keep_branches: validated.keep_branches
      ? mergeStringLists(current.keep_branches, validated.keep_branches, merge)
      : [...current.keep_branches],
    rotate_mb: {
      agy: validated.rotate_mb?.agy ?? current.rotate_mb.agy,
      omp: validated.rotate_mb?.omp ?? current.rotate_mb.omp,
    },
    agy_history: nextAgyHistory,
    trust_roots: validated.trust_roots
      ? mergeStringLists(current.trust_roots, validated.trust_roots, merge)
      : [...current.trust_roots],
  };

  const diff: Record<string, FieldDiff> = {};
  if (next.idle !== current.idle) diff.idle = { before: current.idle, after: next.idle };
  if (next.target_ref !== current.target_ref) diff.target_ref = { before: current.target_ref, after: next.target_ref };
  if (!sameStringArray(next.keep_handles, current.keep_handles)) diff.keep_handles = { before: current.keep_handles, after: next.keep_handles };
  if (!sameStringArray(next.keep_projects, current.keep_projects)) diff.keep_projects = { before: current.keep_projects, after: next.keep_projects };
  if (!sameStringArray(next.keep_branches, current.keep_branches)) diff.keep_branches = { before: current.keep_branches, after: next.keep_branches };
  if (next.rotate_mb.agy !== current.rotate_mb.agy) diff["rotate_mb.agy"] = { before: current.rotate_mb.agy, after: next.rotate_mb.agy };
  if (next.rotate_mb.omp !== current.rotate_mb.omp) diff["rotate_mb.omp"] = { before: current.rotate_mb.omp, after: next.rotate_mb.omp };
  const sameAgyHistory =
    (next.agy_history === null && current.agy_history === null) ||
    (next.agy_history !== null &&
      current.agy_history !== null &&
      next.agy_history.older_than === current.agy_history.older_than &&
      next.agy_history.keep_recent === current.agy_history.keep_recent);
  if (!sameAgyHistory) diff.agy_history = { before: current.agy_history, after: next.agy_history };
  if (!sameStringArray(next.trust_roots, current.trust_roots)) {
    diff.trust_roots = { before: current.trust_roots, after: next.trust_roots };
  }

  const changed = Object.keys(diff).length > 0;
  let status: UpdateConfigReport["status"];
  if (!changed) {
    status = "unchanged";
  } else if (dryRun) {
    status = "would_update";
  } else {
    writeFileAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
    status = "updated";
  }

  return { dry_run: dryRun, path: configPath, status, merged: merge, config: next, diff };
}

function parseSetPairs(pairs: string[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const entry of pairs) {
    const eq = entry.indexOf("=");
    if (eq <= 0) throw new Error(`invalid --set entry '${entry}'; expected key=value`);
    const key = entry.slice(0, eq).trim();
    const rawVal = entry.slice(eq + 1);
    if (key === "rotate_mb.agy" || key === "rotate_mb.omp") {
      const num = Number(rawVal.trim());
      const sub = key.split(".")[1]!;
      const existing = isPlainObject(patch.rotate_mb) ? patch.rotate_mb : {};
      patch.rotate_mb = { ...existing, [sub]: num };
    } else if (key === "agy_history") {
      const trimmed = rawVal.trim().toLowerCase();
      if (trimmed === "null" || trimmed === "false" || trimmed === "off" || trimmed === "disabled") {
        patch.agy_history = null;
      } else {
        throw new Error(`invalid --set agy_history value '${rawVal}'; use null/false/off or agy_history.older_than / agy_history.keep_recent`);
      }
    } else if (key === "agy_history.older_than") {
      const existing = isPlainObject(patch.agy_history) ? patch.agy_history : {};
      patch.agy_history = { ...existing, older_than: rawVal.trim() };
    } else if (key === "agy_history.keep_recent") {
      const num = Number(rawVal.trim());
      const existing = isPlainObject(patch.agy_history) ? patch.agy_history : {};
      patch.agy_history = { ...existing, keep_recent: num };
    } else if (key === "keep_handles" || key === "keep_projects" || key === "keep_branches" || key === "trust_roots") {
      patch[key] = rawVal.trim() === "" ? [] : rawVal.split(",").map((v) => v.trim());
    } else {
      patch[key] = rawVal;
    }
  }
  return patch;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        config: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        show: { type: "boolean", default: false },
        update: { type: "string" },
        set: { type: "string", multiple: true, default: [] },
        merge: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log(
        "Usage: mise x bun -- bun --no-env-file setup.ts [--config <path>] [--dry-run] [--show] [--update '<json-patch>'] [--set key=value]... [--merge]",
      );
      process.exit(0);
    }
    if (values.show && (values.update !== undefined || values.set.length > 0)) {
      throw new Error("--show cannot be combined with --update or --set");
    }
    if (values.show) {
      console.log(JSON.stringify(showConfig({ configPath: values.config })));
    } else if (values.update !== undefined || values.set.length > 0) {
      let jsonPatch: Record<string, unknown> = {};
      if (values.update !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(values.update);
        } catch {
          throw new Error("--update value must be valid JSON");
        }
        if (!isPlainObject(parsed)) throw new Error("--update value must be a JSON object");
        jsonPatch = parsed;
      }
      const setPatch = parseSetPairs(values.set);
      const combinedRotate =
        isPlainObject(jsonPatch.rotate_mb) && isPlainObject(setPatch.rotate_mb)
          ? { ...jsonPatch.rotate_mb, ...setPatch.rotate_mb }
          : undefined;
      const combinedAgyHistory =
        isPlainObject(jsonPatch.agy_history) && isPlainObject(setPatch.agy_history)
          ? { ...jsonPatch.agy_history, ...setPatch.agy_history }
          : undefined;
      const patch = {
        ...jsonPatch,
        ...setPatch,
        ...(combinedRotate ? { rotate_mb: combinedRotate } : {}),
        ...(combinedAgyHistory ? { agy_history: combinedAgyHistory } : {}),
      };
      console.log(JSON.stringify(updateConfig({
        configPath: values.config,
        patch,
        merge: values.merge,
        dryRun: values["dry-run"],
      })));
    } else {
      console.log(JSON.stringify(runSetup({ configPath: values.config, dryRun: values["dry-run"] })));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
