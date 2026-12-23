import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_CONFIG = {
  idle: "30m",
  target_ref: "origin/main",
  keep_handles: [] as string[],
  keep_projects: [] as string[],
  keep_branches: [] as string[],
  rotate_mb: { agy: 25, omp: 20 },
};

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

export function defaultToolChecker(tool: string): boolean {
  try {
    return typeof Bun.which(tool) === "string";
  } catch {
    return false;
  }
}

export function runSetup(options: SetupOptions = {}): SetupReport {
  const homeDir = process.env.HOME ?? "";
  const configPath = options.configPath ?? join(homeDir, ".moshi", "chief", "chief-staff.json");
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
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingKeys = Object.keys(parsed);
      }
    } catch {
      existingKeys = [];
    }
  } else if (dryRun) {
    status = "would_create";
  } else {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, "utf8");
    status = "created";
  }

  return {
    dry_run: dryRun,
    ready: missingRequired.length === 0,
    tools: { required, optional, missing_required: missingRequired },
    config: { path: configPath, status, ...(existingKeys ? { existing_keys: existingKeys } : {}) },
  };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        config: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log("Usage: mise x bun -- bun --no-env-file setup.ts [--config <path>] [--dry-run]");
      process.exit(0);
    }
    console.log(JSON.stringify(runSetup({ configPath: values.config, dryRun: values["dry-run"] })));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
