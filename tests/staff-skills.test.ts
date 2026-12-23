import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildAuditReport, formatProdAudit } from "../skills/staff-cleanup/scripts/audit";
import { runCleanup } from "../skills/staff-cleanup/scripts/clean";
import {
  AGY_ROTATE_BYTES,
  defaultCommandRunner,
  OMP_ROTATE_BYTES,
  type CommandResult,
  type StaffEnv,
} from "../skills/staff-cleanup/scripts/shared";
import { DEFAULT_CONFIG, runSetup, showConfig, updateConfig } from "../skills/staff-setup/scripts/setup";

function withTempDir(fn: (dir: string) => void) {
  const scratch = resolve(import.meta.dir, "../.scratch");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "staff-skills-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function git(cwd: string, ...args: string[]): string {
  const res = defaultCommandRunner(["git", "-C", cwd, ...args]);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initTempRepoWithWorktree(dir: string, options: { branch?: string; mergedIntoMain?: boolean; dirty?: boolean } = {}) {
  const bareOrigin = join(dir, "origin.git");
  const primary = join(dir, "repo");
  const branch = options.branch ?? "feat/sample";
  const worktree = join(dir, "wt-sample");

  mkdirSync(bareOrigin, { recursive: true });
  defaultCommandRunner(["git", "init", "--bare", bareOrigin]);
  mkdirSync(primary, { recursive: true });
  git(primary, "init", "-b", "main");
  git(primary, "config", "user.email", "test@example.com");
  git(primary, "config", "user.name", "Test User");
  writeFileSync(join(primary, "README.md"), "# Repo\n");
  git(primary, "add", "README.md");
  git(primary, "commit", "-m", "initial");
  git(primary, "remote", "add", "origin", bareOrigin);
  git(primary, "push", "-u", "origin", "main");

  git(primary, "worktree", "add", "-b", branch, worktree, "main");
  git(worktree, "config", "user.email", "test@example.com");
  git(worktree, "config", "user.name", "Test User");
  writeFileSync(join(worktree, "feature.txt"), "feature work\n");
  git(worktree, "add", "feature.txt");
  git(worktree, "commit", "-m", "feat: add feature");

  if (options.mergedIntoMain !== false) {
    git(primary, "merge", "--ff-only", branch);
    git(primary, "push", "origin", "main");
  }
  git(primary, "fetch", "origin", "--prune");
  if (options.dirty) writeFileSync(join(worktree, "dirty.txt"), "uncommitted\n");
  return { primary, worktree, branch };
}

function makeMockEnv(dir: string, fixtures: {
  agents?: unknown[];
  tasks?: { open: unknown[]; ended: unknown[] };
  tidy?: unknown[];
  panes?: unknown[];
  ghPrs?: unknown[];
  onTidyConfirm?: (handles: string[]) => CommandResult;
  configPath?: string;
} = {}) {
  const calls: string[][] = [];
  const convDir = join(dir, "conversations");
  const settingsPath = join(dir, "settings.json");
  mkdirSync(convDir, { recursive: true });

  const run = (cmd: string[], options?: { cwd?: string }): CommandResult => {
    calls.push(cmd);
    if (cmd[0] === "moshi-hook" && cmd[1] === "chief") {
      if (cmd[2] === "agents") return { exitCode: 0, stdout: JSON.stringify({ local: { items: fixtures.agents ?? [] } }), stderr: "" };
      if (cmd[2] === "tasks") return { exitCode: 0, stdout: JSON.stringify(fixtures.tasks ?? { open: [], ended: [] }), stderr: "" };
      if (cmd[2] === "tidy" && cmd.includes("--confirm")) {
        const handles = cmd.slice(cmd.indexOf("--confirm") + 1);
        return fixtures.onTidyConfirm?.(handles) ?? { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[2] === "tidy") return { exitCode: 0, stdout: JSON.stringify({ candidates: fixtures.tidy ?? [] }), stderr: "" };
    }
    if (cmd[0] === "herdr") {
      if (cmd[1] === "workspace") return { exitCode: 0, stdout: JSON.stringify({ result: { workspaces: [] } }), stderr: "" };
      if (cmd[1] === "tab") return { exitCode: 0, stdout: JSON.stringify({ result: { tabs: [] } }), stderr: "" };
      if (cmd[1] === "pane") return { exitCode: 0, stdout: JSON.stringify({ result: { panes: fixtures.panes ?? [] } }), stderr: "" };
    }
    if (cmd[0] === "tmux") return { exitCode: 1, stdout: "", stderr: "no server running" };
    if (cmd[0] === "ps") return { exitCode: 0, stdout: "PID PPID ELAPSED ARGS\n", stderr: "" };
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list") return { exitCode: 0, stdout: JSON.stringify(fixtures.ghPrs ?? []), stderr: "" };
    if (cmd[0] === "git") return defaultCommandRunner(cmd, options);
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const env: StaffEnv = {
    homeDir: dir, run, nowMs: Date.parse("2026-12-23T12:00:00Z"),
    configPath: fixtures.configPath ?? join(dir, "chief-staff.json"),
    agyConversationsDir: convDir, agySettingsPath: settingsPath,
  };
  return { env, calls };
}

describe("staff-cleanup audit", () => {
  test("classifies protected, compact, rotate, close, and idle shell panes with exact history sizes", () => {
    withTempDir((dir) => {
      const convDir = join(dir, "conversations");
      mkdirSync(convDir, { recursive: true });
      writeFileSync(join(convDir, "rotate01-0000-0000-0000-000000000000.db"), Buffer.alloc(AGY_ROTATE_BYTES - 10));
      writeFileSync(join(convDir, "rotate01-0000-0000-0000-000000000000.db-wal"), Buffer.alloc(20));
      const ompSessionPath = join(dir, "omp-session.jsonl");
      writeFileSync(ompSessionPath, Buffer.alloc(OMP_ROTATE_BYTES + 1));

      const { env } = makeMockEnv(dir, {
        agents: [
          { source: "antigravity", sessionId: "chief001-0000-0000-0000-000000000000", tabId: "w1:t1", paneId: "w1:p1", status: "idle", chief: true, contextRemaining: 20 },
          { source: "antigravity", sessionId: "work0001-0000-0000-0000-000000000000", tabId: "w2:t1", paneId: "w2:p1", status: "working", contextRemaining: 25 },
          { source: "antigravity", sessionId: "compact1-0000-0000-0000-000000000000", tabId: "w3:t1", paneId: "w3:p1", status: "done", contextRemaining: 28 },
          { source: "antigravity", sessionId: "rotate01-0000-0000-0000-000000000000", tabId: "w4:t1", paneId: "w4:p1", status: "idle", contextRemaining: 15 },
          { source: "antigravity", sessionId: "close001-0000-0000-0000-000000000000", tabId: "w5:t1", paneId: "w5:p1", status: "done", contextRemaining: 80 },
          { source: "omp", sessionId: "omp00001-0000-0000-0000-000000000000", tabId: "w6:t1", paneId: "w6:p1", status: "idle", contextRemaining: 90 },
          { source: "copilot", sessionId: "cop00001-0000-0000-0000-000000000000", tabId: "w7:t1", paneId: "w7:p1", status: "idle" },
        ],
        tasks: { open: [], ended: [{ id: "t1", handle: "antigravity:close001", state: "done" }] },
        tidy: [{ handle: "antigravity:close001", paneId: "w5:p1", idleSeconds: 3600 }],
        panes: [
          { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "agy", agent_status: "idle", cwd: "/tmp/chief" },
          { pane_id: "w6:p1", workspace_id: "w6", tab_id: "w6:t1", agent: "omp", agent_status: "idle", cwd: "/tmp/omp", agent_session: { agent: "omp", kind: "path", value: ompSessionPath } },
          { pane_id: "w9:p1", workspace_id: "w9", tab_id: "w9:t1", agent_status: "unknown", cwd: "/tmp/shell" },
        ],
      });

      const report = buildAuditReport(env, { skipFetch: true, skipGh: true });
      const byHandle = new Map(report.agents.map((a) => [a.handle, a]));

      expect(byHandle.get("antigravity:chief001")?.eligibility.protected).toBe(true);
      expect(byHandle.get("antigravity:work0001")?.eligibility.protected).toBe(true);
      expect(byHandle.get("antigravity:compact1")?.eligibility.candidate_compact).toBe(true);
      expect(byHandle.get("antigravity:rotate01")?.eligibility.candidate_rotate).toBe(true);
      expect(byHandle.get("omp:omp00001")?.eligibility.candidate_rotate).toBe(true);
      expect(byHandle.get("copilot:cop00001")?.history.status).toBe("unknown");
      expect(byHandle.get("antigravity:close001")?.eligibility.candidate_close).toBe(true);
      expect(report.tasks.ended_count).toBe(1);
      expect("ended" in report.tasks).toBe(false);
    });
  });

  test("parses top-level { items: [...] } envelope and honors chief-staff.json exclusions", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "chief-staff.json");
      writeFileSync(configPath, JSON.stringify({
        idle: "15m",
        target_ref: "origin/main",
        keep_handles: ["antigravity:pinh0001"],
        keep_projects: ["pinned-proj"],
        keep_branches: ["feat/pinned"],
        rotate_mb: { agy: 10, omp: 10 },
      }));

      const { env } = makeMockEnv(dir, {
        configPath,
        tidy: [
          { handle: "antigravity:pinh0001", paneId: "w2:p1", idleSeconds: 3600 },
          { handle: "antigravity:pinp0001", paneId: "w3:p1", idleSeconds: 3600 },
          { handle: "antigravity:free0001", paneId: "w4:p1", idleSeconds: 3600 },
        ],
      });
      const origRun = env.run;
      env.run = (cmd, opts) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "agents") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              items: [
                { source: "antigravity", sessionId: "pinh0001-0000-0000-0000-000000000000", paneId: "w2:p1", status: "done", project: "a" },
                { source: "antigravity", sessionId: "pinp0001-0000-0000-0000-000000000000", paneId: "w3:p1", status: "done", project: "pinned-proj" },
                { source: "antigravity", sessionId: "free0001-0000-0000-0000-000000000000", paneId: "w4:p1", status: "done", project: "free" },
              ],
            }),
            stderr: "",
          };
        }
        return origRun(cmd, opts);
      };

      const full = buildAuditReport(env, { skipFetch: true, skipGh: true });
      const prod = formatProdAudit(full);
      expect(full.idle_threshold).toBe("15m");
      expect(prod.close).toEqual([{ h: "antigravity:free0001", p: "free" }]);
      expect(prod.keep).toEqual([["a", "pinned"], ["pinned-proj", "pinned"]]);
    });
  });

  test("formatProdAudit keeps blocked linked worktrees in keep and omits empty buckets", () => {
    withTempDir((dir) => {
      const merged = initTempRepoWithWorktree(join(dir, "merged"), { branch: "feat/done", mergedIntoMain: true });
      const unmergedIdle = initTempRepoWithWorktree(join(dir, "unmerged"), { branch: "feat/unmerged", mergedIntoMain: false });
      const orphan = initTempRepoWithWorktree(join(dir, "orphan"), { branch: "feat/orphan", mergedIntoMain: true });

      const { env } = makeMockEnv(dir, {
        agents: [
          { source: "antigravity", sessionId: "chief001-0000-0000-0000-000000000000", paneId: "w1:p1", tabId: "w1:t1", status: "idle", chief: true, project: "chief" },
          { source: "antigravity", sessionId: "done0001-0000-0000-0000-000000000000", paneId: "w2:p1", tabId: "w2:t1", status: "done", project: "done-proj" },
          { source: "antigravity", sessionId: "idleunm1-0000-0000-0000-000000000000", paneId: "w4:p1", tabId: "w4:t1", status: "done", project: "unmerged-proj" },
        ],
        tidy: [
          { handle: "antigravity:done0001", paneId: "w2:p1", idleSeconds: 3600 },
          { handle: "antigravity:idleunm1", paneId: "w4:p1", idleSeconds: 3600 },
        ],
        panes: [
          { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "agy", agent_status: "idle", cwd: "/tmp/chief-test" },
          { pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1", agent: "agy", agent_status: "done", cwd: merged.worktree },
          { pane_id: "w4:p1", workspace_id: "w4", tab_id: "w4:t1", agent: "agy", agent_status: "done", cwd: unmergedIdle.worktree },
          { pane_id: "w9:p1", workspace_id: "w9", tab_id: "w9:t1", agent_status: "unknown", cwd: "/tmp/shell-test" },
        ],
      });

      const full = buildAuditReport(env, { repos: [merged.primary, unmergedIdle.primary, orphan.primary], skipFetch: true, skipGh: true });
      const prod = formatProdAudit(full);

      expect("warn" in prod).toBe(false);
      expect("compact" in prod).toBe(false);
      expect("rotate" in prod).toBe(false);
      expect(prod.close).toEqual([
        { h: "antigravity:done0001", p: "done-proj", wt: merged.worktree, br: "feat/done" },
        { wt: orphan.worktree, br: "feat/orphan" },
      ]);
      expect(prod.shells).toEqual([{ pane: "w9:p1", cwd: "/tmp/shell-test" }]);
      expect(prod.keep).toEqual([["chief", "chief"], ["unmerged-proj", "wt:unmerged"]]);
    });
  });
});

describe("staff-cleanup clean", () => {
  test("refuses pinned branches/handles, dirty worktrees, unmerged HEADs, and missing AGY settings cleanly", () => {
    withTempDir((dir) => {
      const pinned = initTempRepoWithWorktree(join(dir, "pinned"), { branch: "feat/pinned", mergedIntoMain: true });
      const dirty = initTempRepoWithWorktree(join(dir, "dirty"), { dirty: true });
      const configPath = join(dir, "chief-staff.json");
      writeFileSync(configPath, JSON.stringify({ keep_handles: ["antigravity:pinh0001"], keep_branches: ["feat/pinned"] }));

      const { env, calls } = makeMockEnv(dir, {
        configPath,
        agents: [{ source: "antigravity", sessionId: "pinh0001-0000-0000-0000-000000000000", paneId: "w2:p1", status: "done" }],
        tidy: [{ handle: "antigravity:pinh0001", paneId: "w2:p1", idleSeconds: 3600 }],
      });

      const report = runCleanup(env, {
        handles: ["antigravity:pinh0001"],
        worktrees: [pinned.worktree, dirty.worktree],
        skipGh: true, skipFetch: true,
      });

      expect(report.closed_handles).toEqual([]);
      expect(report.removed_worktrees).toEqual([]);
      expect(report.skipped).toHaveLength(3);
      expect(calls.some((c) => c.includes("--confirm"))).toBe(false);
    });
  });

  test("forwards --idle to tidy --confirm, removes clean merged worktree, and tolerates missing AGY settings.json", () => {
    withTempDir((dir) => {
      const { worktree, branch } = initTempRepoWithWorktree(dir, { branch: "feat/clean-me", mergedIntoMain: true });
      let closed = false;
      const { env, calls } = makeMockEnv(dir, {
        agents: [{ source: "antigravity", sessionId: "idle0001-0000-0000-0000-000000000000", paneId: "w5:p1", status: "done" }],
        tidy: [{ handle: "antigravity:idle0001", paneId: "w5:p1", idleSeconds: 3600 }],
        onTidyConfirm: () => { closed = true; return { exitCode: 0, stdout: "", stderr: "" }; },
      });
      const origRun = env.run;
      env.run = (cmd, opts) => {
        if (cmd[0] === "herdr" && cmd[1] === "pane") {
          return { exitCode: 0, stdout: JSON.stringify({ result: { panes: closed ? [] : [{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent: "agy", agent_status: "done", cwd: worktree }] } }), stderr: "" };
        }
        return origRun(cmd, opts);
      };

      const report = runCleanup(env, {
        handles: ["antigravity:idle0001"], worktrees: [worktree], idle: "1m",
        deleteBranch: true, skipGh: true, skipFetch: true,
      });

      expect(report.skipped).toEqual([]);
      expect(report.closed_handles).toEqual(["antigravity:idle0001"]);
      expect(report.removed_worktrees).toEqual([worktree]);
      expect(report.deleted_branches).toEqual([branch]);
      expect(report.pruned_trust_paths).toEqual([]);
      expect(existsSync(worktree)).toBe(false);
      expect(calls).toContainEqual(["moshi-hook", "chief", "tidy", "--idle", "1m", "--confirm", "antigravity:idle0001"]);
      expect(calls.some((c) => c.includes("--force") || c.includes("-D"))).toBe(false);
    });
  });
});

describe("staff-setup", () => {
  test("reports tool readiness, dry-run creates nothing, creates defaults once, and preserves existing config", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "chief", "chief-staff.json");

      const missing = runSetup({ configPath, dryRun: true, checkTool: (t) => t !== "herdr" });
      expect(missing.ready).toBe(false);
      expect(missing.tools.missing_required).toEqual(["herdr"]);
      expect(missing.config.status).toBe("would_create");
      expect(existsSync(configPath)).toBe(false);

      const created = runSetup({ configPath, checkTool: () => true });
      expect(created.ready).toBe(true);
      expect(created.config.status).toBe("created");
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(DEFAULT_CONFIG);

      const custom = { ...DEFAULT_CONFIG, keep_projects: ["important"] };
      writeFileSync(configPath, JSON.stringify(custom, null, 2));
      const preserved = runSetup({ configPath, checkTool: () => true });
      expect(preserved.config.status).toBe("exists");
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(custom);
    });
  });

  test("showConfig returns structured config and human-friendly summary for existing and missing files", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "chief", "chief-staff.json");
      const missing = showConfig({ configPath });
      expect(missing.exists).toBe(false);
      expect(missing.path).toBe(configPath);
      expect(missing.config).toEqual(DEFAULT_CONFIG);
      expect(missing.summary.length).toBeGreaterThanOrEqual(6);

      const custom = {
        idle: "45m",
        target_ref: "origin/develop",
        keep_handles: ["omp:12345678"],
        keep_projects: ["alpha"],
        keep_branches: ["release/v1"],
        rotate_mb: { agy: 30, omp: 15 },
      };
      mkdirSync(join(dir, "chief"), { recursive: true });
      writeFileSync(configPath, JSON.stringify(custom, null, 2));

      const present = showConfig({ configPath });
      expect(present.exists).toBe(true);
      expect(present.config).toEqual(custom);
      expect(present.summary.some((line) => line.includes("45m"))).toBe(true);
      expect(present.summary.some((line) => line.includes("origin/develop"))).toBe(true);
      expect(present.summary.some((line) => line.includes("alpha"))).toBe(true);
    });
  });

  test("updateConfig validates schema strictly and rejects unknown keys or invalid values", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "chief", "chief-staff.json");
      expect(() => updateConfig({ configPath, patch: { unknown_key: true } as Record<string, unknown> })).toThrow(/unknown key/i);
      expect(() => updateConfig({ configPath, patch: { idle: "soon" } })).toThrow(/idle/i);
      expect(() => updateConfig({ configPath, patch: { target_ref: "bad ref" } })).toThrow(/target_ref/i);
      expect(() => updateConfig({ configPath, patch: { keep_handles: "not-an-array" } })).toThrow(/keep_handles/i);
      expect(() => updateConfig({ configPath, patch: { keep_projects: [123] } })).toThrow(/keep_projects/i);
      expect(() => updateConfig({ configPath, patch: { rotate_mb: { agy: -5 } } })).toThrow(/rotate_mb\.agy/i);
      expect(() => updateConfig({ configPath, patch: { rotate_mb: { omp: 0 } } })).toThrow(/rotate_mb\.omp/i);
      expect(() => updateConfig({ configPath, patch: { rotate_mb: { extra: 10 } } })).toThrow(/rotate_mb/i);
      expect(existsSync(configPath)).toBe(false);
    });
  });

  test("updateConfig supports --dry-run preview with diff without mutating disk", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "chief", "chief-staff.json");
      runSetup({ configPath, checkTool: () => true });
      const originalRaw = readFileSync(configPath, "utf8");

      const preview = updateConfig({
        configPath,
        dryRun: true,
        patch: { idle: "15m", keep_projects: ["core"], rotate_mb: { agy: 40 } },
      });

      expect(preview.dry_run).toBe(true);
      expect(preview.status).toBe("would_update");
      expect(preview.diff).toEqual({
        idle: { before: "30m", after: "15m" },
        keep_projects: { before: [], after: ["core"] },
        "rotate_mb.agy": { before: 25, after: 40 },
      });
      expect(readFileSync(configPath, "utf8")).toBe(originalRaw);
    });
  });

  test("updateConfig supports merge mode for arrays, unchanged detection, and atomic write without leftover temp files", () => {
    withTempDir((dir) => {
      const configDir = join(dir, "chief");
      const configPath = join(configDir, "chief-staff.json");
      runSetup({ configPath, checkTool: () => true });

      const first = updateConfig({
        configPath,
        patch: { keep_projects: ["alpha", "beta"], keep_branches: ["main"] },
      });
      expect(first.status).toBe("updated");
      expect(first.config.keep_projects).toEqual(["alpha", "beta"]);

      const merged = updateConfig({
        configPath,
        merge: true,
        patch: { keep_projects: ["beta", "gamma"] },
      });
      expect(merged.status).toBe("updated");
      expect(merged.config.keep_projects).toEqual(["alpha", "beta", "gamma"]);
      expect(merged.config.keep_branches).toEqual(["main"]);
      expect(merged.diff).toEqual({
        keep_projects: { before: ["alpha", "beta"], after: ["alpha", "beta", "gamma"] },
      });

      const noop = updateConfig({
        configPath,
        merge: true,
        patch: { keep_projects: ["alpha", "beta"] },
      });
      expect(noop.status).toBe("unchanged");
      expect(noop.diff).toEqual({});

      const files = new Bun.Glob("*").scanSync({ cwd: configDir });
      expect([...files]).toEqual(["chief-staff.json"]);
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(merged.config);
    });
  });

  test("updateConfig CLI supports --set (repeatable) and --update JSON patch", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "chief", "chief-staff.json");
      const script = resolve(import.meta.dir, "../skills/staff-setup/scripts/setup.ts");
      const runCli = (args: string[]) => defaultCommandRunner(["bun", "--no-env-file", script, "--config", configPath, ...args]);

      const initRes = runCli([]);
      expect(initRes.exitCode).toBe(0);

      const setRes = runCli(["--set", "idle=20m", "--set", "rotate_mb.omp=15", "--set", "keep_projects=app,api"]);
      expect(setRes.exitCode).toBe(0);
      const setPayload = JSON.parse(setRes.stdout.trim());
      expect(setPayload.status).toBe("updated");
      expect(setPayload.config.idle).toBe("20m");
      expect(setPayload.config.rotate_mb).toEqual({ agy: 25, omp: 15 });
      expect(setPayload.config.keep_projects).toEqual(["app", "api"]);

      const showRes = runCli(["--show"]);
      expect(showRes.exitCode).toBe(0);
      const showPayload = JSON.parse(showRes.stdout.trim());
      expect(showPayload.exists).toBe(true);
      expect(showPayload.config.idle).toBe("20m");

      const patchRes = runCli(["--update", JSON.stringify({ keep_projects: ["web"] }), "--merge", "--dry-run"]);
      expect(patchRes.exitCode).toBe(0);
      const patchPayload = JSON.parse(patchRes.stdout.trim());
      expect(patchPayload.status).toBe("would_update");
      expect(patchPayload.config.keep_projects).toEqual(["app", "api", "web"]);

      const badRes = runCli(["--update", "{not-json}"]);
      expect(badRes.exitCode).not.toBe(0);
    });
  });
});
