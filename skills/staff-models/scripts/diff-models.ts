#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

export interface ModelInfo {
  id: string;
  label: string;
}

export interface ModelSnapshot {
  schema_version: number;
  snapshot_date: string;
  source?: string;
  docs_url?: string;
  tiers?: Record<string, string>;
  non_default_alternatives?: string[];
  models: ModelInfo[];
}

export interface LabelChange {
  id: string;
  before: string;
  after: string;
}

export interface DiffResult {
  snapshot_path: string;
  snapshot_date: string;
  added: ModelInfo[];
  removed: ModelInfo[];
  label_changed: LabelChange[];
  unchanged_count: number;
  drift: boolean;
  dry_run: boolean;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string[]) => CommandResult;

export interface DiffEnv {
  cwd: string;
  run: CommandRunner;
  readFile?: (path: string) => string;
}

export interface ParsedDiffArgs {
  snapshot?: string;
  dryRun: boolean;
  pretty: boolean;
  help: boolean;
}

export function defaultSnapshotPath(): string {
  return join(dirname(import.meta.path), "..", "references", "models-snapshot.json");
}

export function defaultCommandRunner(cmd: string[]): CommandResult {
  try {
    const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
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

export function defaultDiffEnv(): DiffEnv {
  return {
    cwd: process.cwd(),
    run: defaultCommandRunner,
    readFile: (p) => readFileSync(p, "utf8"),
  };
}

export function stripAnsi(raw: string): string {
  return raw.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");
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

export function parseSnapshot(rawJson: string, snapshotPath: string): ModelSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in snapshot '${snapshotPath}': ${detail}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid snapshot '${snapshotPath}': expected a JSON object`);
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.snapshot_date !== "string" || !obj.snapshot_date.trim()) {
    throw new Error(`Invalid snapshot '${snapshotPath}': missing non-empty 'snapshot_date'`);
  }
  if (!Array.isArray(obj.models)) {
    throw new Error(`Invalid snapshot '${snapshotPath}': 'models' must be an array`);
  }

  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of obj.models) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof (entry as Record<string, unknown>).id !== "string" ||
      !(entry as Record<string, unknown>).id.toString().trim() ||
      typeof (entry as Record<string, unknown>).label !== "string" ||
      !(entry as Record<string, unknown>).label.toString().trim()
    ) {
      throw new Error(`Invalid snapshot '${snapshotPath}': each model entry requires non-empty string 'id' and 'label'`);
    }
    const id = (entry as { id: string }).id.trim();
    const label = (entry as { label: string }).label.trim();
    if (seen.has(id)) {
      throw new Error(`Invalid snapshot '${snapshotPath}': duplicate model id '${id}'`);
    }
    seen.add(id);
    models.push({ id, label });
  }

  return {
    schema_version: typeof obj.schema_version === "number" ? obj.schema_version : 1,
    snapshot_date: obj.snapshot_date.trim(),
    models,
  };
}

export function diffModels(snapshot: ModelSnapshot, liveModels: ModelInfo[], snapshotPath: string, dryRun = false): DiffResult {
  const snapMap = new Map<string, string>(snapshot.models.map((m) => [m.id, m.label]));
  const liveMap = new Map<string, string>(liveModels.map((m) => [m.id, m.label]));

  const added: ModelInfo[] = [];
  const removed: ModelInfo[] = [];
  const labelChanged: LabelChange[] = [];
  let unchangedCount = 0;

  for (const live of liveModels) {
    const before = snapMap.get(live.id);
    if (before === undefined) {
      added.push({ id: live.id, label: live.label });
    } else if (before !== live.label) {
      labelChanged.push({ id: live.id, before, after: live.label });
    } else {
      unchangedCount += 1;
    }
  }

  for (const snap of snapshot.models) {
    if (!liveMap.has(snap.id)) {
      removed.push({ id: snap.id, label: snap.label });
    }
  }

  added.sort((a, b) => a.id.localeCompare(b.id));
  removed.sort((a, b) => a.id.localeCompare(b.id));
  labelChanged.sort((a, b) => a.id.localeCompare(b.id));

  return {
    snapshot_path: snapshotPath,
    snapshot_date: snapshot.snapshot_date,
    added,
    removed,
    label_changed: labelChanged,
    unchanged_count: unchangedCount,
    drift: added.length > 0 || removed.length > 0 || labelChanged.length > 0,
    dry_run: dryRun,
  };
}

export function parseDiffArgs(argv: string[]): ParsedDiffArgs {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      snapshot: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      pretty: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    return { dryRun: false, pretty: false, help: true };
  }

  if (values.snapshot !== undefined && !values.snapshot.trim()) {
    throw new Error("--snapshot requires a non-empty file path");
  }

  return {
    snapshot: values.snapshot?.trim(),
    dryRun: Boolean(values["dry-run"]),
    pretty: Boolean(values.pretty),
    help: false,
  };
}

export function runDiff(args: ParsedDiffArgs, env: DiffEnv): DiffResult {
  const readFile = env.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const snapshotPath = args.snapshot ? resolve(env.cwd, args.snapshot) : defaultSnapshotPath();

  let rawSnapshot: string;
  try {
    rawSnapshot = readFile(snapshotPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read snapshot '${snapshotPath}': ${detail}`);
  }

  const snapshot = parseSnapshot(rawSnapshot, snapshotPath);

  const res = env.run(["agy", "models"]);
  if (res.exitCode !== 0) {
    const detail = stripAnsi(res.stderr || res.stdout).trim();
    throw new Error(`Failed to list live models via 'agy models' (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`);
  }

  const liveModels = parseAgyModelsOutput(`${res.stdout}\n${res.stderr}`);
  if (liveModels.length === 0) {
    throw new Error("Live 'agy models' returned no parseable model IDs");
  }

  return diffModels(snapshot, liveModels, snapshotPath, args.dryRun);
}

function usage(): string {
  return [
    "Usage: mise x bun -- bun --no-env-file scripts/diff-models.ts [flags]",
    "",
    "Flags:",
    "  --snapshot <path>   Override snapshot JSON path (default: ../references/models-snapshot.json)",
    "  --dry-run           Explicit read-only preview mode (script never mutates files)",
    "  --pretty            Pretty-print JSON output",
    "  -h, --help          Show this help",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const parsed = parseDiffArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(usage());
      process.exit(0);
    }
    const result = runDiff(parsed, defaultDiffEnv());
    console.log(JSON.stringify(result, null, parsed.pretty ? 2 : 0));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
