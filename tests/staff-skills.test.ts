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
  workspaces?: unknown[];
  tabs?: unknown[];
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
      if (cmd[1] === "workspace") return { exitCode: 0, stdout: JSON.stringify({ result: { workspaces: fixtures.workspaces ?? [] } }), stderr: "" };
      if (cmd[1] === "tab") return { exitCode: 0, stdout: JSON.stringify({ result: { tabs: fixtures.tabs ?? [] } }), stderr: "" };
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

      expect(byHandle.get("antigravity:chief001-0000-0000-0000-000000000000")?.eligibility.protected).toBe(true);
      expect(byHandle.get("antigravity:work0001-0000-0000-0000-000000000000")?.eligibility.protected).toBe(true);
      expect(byHandle.get("antigravity:compact1-0000-0000-0000-000000000000")?.eligibility.candidate_compact).toBe(true);
      expect(byHandle.get("antigravity:rotate01-0000-0000-0000-000000000000")?.eligibility.candidate_rotate).toBe(true);
      expect(byHandle.get("omp:omp00001-0000-0000-0000-000000000000")?.eligibility.candidate_rotate).toBe(true);
      expect(byHandle.get("copilot:cop00001-0000-0000-0000-000000000000")?.history.status).toBe("unknown");
      expect(byHandle.get("antigravity:close001-0000-0000-0000-000000000000")?.eligibility.candidate_close).toBe(true);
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
      expect(prod.close).toEqual([{
        h: "antigravity:free0001-0000-0000-0000-000000000000",
        th: "antigravity:free0001",
        p: "free",
        pane: "w4:p1",
        idle_s: 3600,
        why_close: "tidy_idle",
      }]);
      expect(prod.keep).toEqual([
        { h: "antigravity:pinh0001-0000-0000-0000-000000000000", th: "antigravity:pinh0001", p: "a", pane: "w2:p1", idle_s: 3600, why: "pin:h" },
        { h: "antigravity:pinp0001-0000-0000-0000-000000000000", th: "antigravity:pinp0001", p: "pinned-proj", pane: "w3:p1", idle_s: 3600, why: "pin:p" },
      ]);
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
        {
          h: "antigravity:done0001-0000-0000-0000-000000000000",
          th: "antigravity:done0001",
          p: "done-proj",
          pane: "w2:p1",
          ws: "w2",
          tab: "w2:t1",
          idle_s: 3600,
          wt: merged.worktree,
          br: "feat/done",
          clean: true,
          occ: 0,
          reach: "reachable",
          br_del: "safe_d",
          why_close: "merged_wt",
        },
        {
          wt: orphan.worktree,
          br: "feat/orphan",
          clean: true,
          occ: 0,
          reach: "reachable",
          br_del: "safe_d",
        },
      ]);
      expect(prod.shells).toEqual([{ pane: "w9:p1", ws: "w9", tab: "w9:t1", cwd: "/tmp/shell-test" }]);
      expect(prod.keep).toEqual([
        { h: "antigravity:chief001-0000-0000-0000-000000000000", p: "chief", pane: "w1:p1", ws: "w1", tab: "w1:t1", why: "chief" },
        {
          h: "antigravity:idleunm1-0000-0000-0000-000000000000",
          th: "antigravity:idleunm1",
          p: "unmerged-proj",
          pane: "w4:p1",
          ws: "w4",
          tab: "w4:t1",
          idle_s: 3600,
          wt: unmergedIdle.worktree,
          br: "feat/unmerged",
          why: "wt_blocked",
          wt_why: "unmerged",
        },
      ]);
    });
  });

  test("keeps UUIDv7 omp handles unambiguous, avoids cross-joining worktrees, and checks otherOccupants by pane/full handle", () => {
    withTempDir((dir) => {
      const wtA = initTempRepoWithWorktree(join(dir, "wtA"), { branch: "feat/demo", mergedIntoMain: true });
      const wtB = initTempRepoWithWorktree(join(dir, "wtB"), { branch: "feat/dispatcharr", mergedIntoMain: false });
      const idA = "01a2aa35-9be3-755b-a333-6084940df797";
      const idB = "01a2aa35-8cae-746e-9abf-3691f44d4639";
      const idC = "01a2aa35-ab17-7000-8000-000000000001";

      const { env } = makeMockEnv(dir, {
        agents: [
          { source: "omp", sessionId: idA, paneId: "w1Y:p4", tabId: "w1Y:t4", status: "done", project: "demo", title: "Resume Nova TV" },
          { source: "omp", sessionId: idB, paneId: "w25:p2", tabId: "w25:t2", status: "done", project: "ism-cloud", title: "Artificial Analysis MCP" },
          { source: "omp", sessionId: idC, paneId: "w1Y:p5", tabId: "w1Y:t5", status: "idle", project: "feat-dispatcharr-logto-access", title: "Logto access review" },
        ],
        tasks: {
          open: [{ id: "t9", handle: "omp:01a2aa35-ab17", sessionId: idC, state: "running" }],
          ended: [],
        },
        tidy: [
          { handle: "omp:01a2aa35-9be3", source: "omp", sessionId: idA, paneId: "w1Y:p4", idleSeconds: 2400 },
          { handle: "omp:01a2aa35-8cae", source: "omp", sessionId: idB, paneId: "w25:p2", idleSeconds: 1800 },
        ],
        panes: [
          // idA and idC occupy DIFFERENT panes of wtA; idB is in wtB
          { pane_id: "w1Y:p4", workspace_id: "w1Y", tab_id: "w1Y:t4", agent: "omp", agent_status: "done", cwd: wtA.worktree },
          { pane_id: "w1Y:p5", workspace_id: "w1Y", tab_id: "w1Y:t5", agent: "omp", agent_status: "idle", cwd: wtA.worktree },
          { pane_id: "w25:p2", workspace_id: "w25", tab_id: "w25:t2", agent: "omp", agent_status: "done", cwd: wtB.worktree },
        ],
      });

      const full = buildAuditReport(env, { repos: [wtA.primary, wtB.primary], skipFetch: true, skipGh: true });
      const byId = new Map(full.agents.map((a) => [a.session_id, a]));
      expect(byId.get(idA)?.handle).toBe(`omp:${idA}`);
      expect(byId.get(idA)?.tidy_handle).toBe("omp:01a2aa35-9be3");
      expect(byId.get(idB)?.handle).toBe(`omp:${idB}`);
      expect(byId.get(idB)?.tidy_handle).toBe("omp:01a2aa35-8cae");
      expect(byId.get(idC)?.handle).toBe(`omp:${idC}`);

      // Open task on idC must NOT leak onto idA or idB
      expect(byId.get(idA)?.open_tasks).toEqual([]);
      expect(byId.get(idB)?.open_tasks).toEqual([]);
      expect(byId.get(idC)?.open_tasks).toEqual(["t9"]);

      const prod = formatProdAudit(full);
      // wtA still has idC in w1Y:p5, so idA must NOT appear in close
      expect(prod.close).toBeUndefined();
      const keepA = prod.keep?.find((k) => k.h === `omp:${idA}`);
      const keepB = prod.keep?.find((k) => k.h === `omp:${idB}`);
      const keepC = prod.keep?.find((k) => k.h === `omp:${idC}`);
      expect(keepA?.wt).toBe(wtA.worktree);
      expect(keepA?.wt_why).toBe("occ:w1Y:p5");
      expect(keepB?.wt).toBe(wtB.worktree);
      expect(keepB?.wt_why).toBe("unmerged");
      expect(keepC?.why).toContain("task:t9");
    });
  });

  test("rejects 8-char UUIDv7 prefix matches in tasksForAgent and keep_handles", () => {
    withTempDir((dir) => {
      const idA = "01a2aa35-9be3-755b-a333-6084940df797";
      const idB = "01a2aa35-8cae-746e-9abf-3691f44d4639";
      const configPath = join(dir, "chief-staff.json");
      writeFileSync(configPath, JSON.stringify({ keep_handles: ["omp:01a2aa35", "omp:01a2aa35-9be3"] }));

      const { env } = makeMockEnv(dir, {
        configPath,
        agents: [
          { source: "omp", sessionId: idA, paneId: "w1:p1", status: "done", project: "a" },
          { source: "omp", sessionId: idB, paneId: "w2:p1", status: "done", project: "b" },
        ],
        tasks: {
          open: [{ id: "t-short", handle: "omp:01a2aa35", state: "running" }],
          ended: [],
        },
        tidy: [
          { handle: "omp:01a2aa35-9be3", source: "omp", sessionId: idA, paneId: "w1:p1", idleSeconds: 3600 },
          { handle: "omp:01a2aa35-8cae", source: "omp", sessionId: idB, paneId: "w2:p1", idleSeconds: 3600 },
        ],
      });

      const report = buildAuditReport(env, { skipFetch: true, skipGh: true });
      const byId = new Map(report.agents.map((a) => [a.session_id, a]));
      expect(byId.get(idA)?.eligibility.protected).toBe(true);
      expect(byId.get(idA)?.open_tasks).toEqual([]);
      expect(byId.get(idB)?.eligibility.protected).toBe(false);
      expect(byId.get(idB)?.eligibility.candidate_close).toBe(true);
      expect(byId.get(idB)?.open_tasks).toEqual([]);
    });
  });

  test("formatProdAudit emits complete single-command confirmation metadata", () => {
    withTempDir((dir) => {
      const squash = initTempRepoWithWorktree(join(dir, "squash"), { branch: "feat/squash", mergedIntoMain: false });
      const squashHead = git(squash.worktree, "rev-parse", "HEAD");
      writeFileSync(join(squash.primary, "squash.txt"), "squashed\n");
      git(squash.primary, "add", "squash.txt");
      git(squash.primary, "commit", "-m", "feat: squash merge (#42)");
      git(squash.primary, "push", "origin", "main");
      git(squash.primary, "fetch", "origin", "--prune");
      const mergeSha = git(squash.primary, "rev-parse", "HEAD");

      const unknownRepo = initTempRepoWithWorktree(join(dir, "unknown"), { branch: "feat/unknown", mergedIntoMain: false });
      const ompSessionPath = join(dir, "omp-big.jsonl");
      writeFileSync(ompSessionPath, Buffer.alloc(OMP_ROTATE_BYTES + 1));

      const idClose = "01a2aa49-a47c-7779-ae66-d1905ad835fa";
      const idCompact = "20864689-c401-414c-8383-d5bf98f41c43";
      const idRotate = "01a2aa50-1111-7000-8000-000000000001";
      const idKeep1 = "01a2aa51-1111-7000-8000-000000000001";
      const idKeep2 = "01a2aa52-2222-7000-8000-000000000002";

      const { env } = makeMockEnv(dir, {
        agents: [
          { source: "omp", sessionId: idClose, paneId: "w10:p1", tabId: "w10:t1", status: "done", project: "ism-host", title: "Validator probe" },
          { source: "antigravity", sessionId: idCompact, paneId: "w11:p1", tabId: "w11:t1", status: "done", project: "ci-wins", title: "CI quick wins", contextRemaining: 22 },
          { source: "omp", sessionId: idRotate, paneId: "w12:p1", tabId: "w12:t1", status: "idle", project: "big-omp", title: "Heavy session" },
          { source: "omp", sessionId: idKeep1, paneId: "w13:p1", tabId: "w13:t1", status: "done", project: "agents-hub", title: "HTTP 400 audit" },
          { source: "omp", sessionId: idKeep2, paneId: "w13:p2", tabId: "w13:t2", status: "working", project: "agents-hub", title: "Template sync" },
        ],
        tidy: [
          { handle: "omp:01a2aa49-a47c", source: "omp", sessionId: idClose, paneId: "w10:p1", idleSeconds: 1860 },
        ],
        workspaces: [
          { workspace_id: "w10", label: "ism-host", tab_count: 1, pane_count: 1 },
          { workspace_id: "w99", label: "spare-shell", tab_count: 1, pane_count: 1 },
        ],
        tabs: [
          { tab_id: "w10:t1", workspace_id: "w10", pane_count: 1 },
          { tab_id: "w99:t1", workspace_id: "w99", pane_count: 1 },
        ],
        panes: [
          { pane_id: "w10:p1", workspace_id: "w10", tab_id: "w10:t1", agent: "omp", agent_status: "done", cwd: squash.worktree },
          { pane_id: "w11:p1", workspace_id: "w11", tab_id: "w11:t1", agent: "agy", agent_status: "done", cwd: "/tmp/ci" },
          { pane_id: "w12:p1", workspace_id: "w12", tab_id: "w12:t1", agent: "omp", agent_status: "idle", cwd: "/tmp/big", agent_session: { agent: "omp", kind: "path", value: ompSessionPath } },
          { pane_id: "w13:p1", workspace_id: "w13", tab_id: "w13:t1", agent: "omp", agent_status: "done", cwd: unknownRepo.worktree },
          { pane_id: "w13:p2", workspace_id: "w13", tab_id: "w13:t2", agent: "omp", agent_status: "working", cwd: "/tmp/hub" },
          { pane_id: "w99:p1", workspace_id: "w99", tab_id: "w99:t1", agent_status: "unknown", cwd: "/tmp/shell", foreground_cwd: "/tmp/shell/sub", terminal_title: "zsh" },
        ],
      });
      const origRun = env.run;
      env.run = (cmd, opts) => {
        if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list") {
          if (opts?.cwd === squash.primary) {
            return { exitCode: 0, stdout: JSON.stringify([{ number: 42, url: "https://github.com/org/repo/pull/42", headRefOid: squashHead, mergeCommit: { oid: mergeSha } }]), stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "gh offline" };
        }
        return origRun(cmd, opts);
      };

      const prod = formatProdAudit(buildAuditReport(env, { repos: [squash.primary, unknownRepo.primary], skipFetch: true }));
      expect(prod.close).toEqual([{
        h: `omp:${idClose}`,
        th: "omp:01a2aa49-a47c",
        p: "ism-host",
        t: "Validator probe",
        pane: "w10:p1",
        ws: "w10",
        tab: "w10:t1",
        idle_s: 1860,
        wt: squash.worktree,
        br: "feat/squash",
        clean: true,
        occ: 0,
        reach: "merged_pr",
        pr: 42,
        br_del: "merged_pr_D",
        why_close: "merged_wt",
      }]);
      expect(prod.compact).toEqual([{
        h: `antigravity:${idCompact}`,
        p: "ci-wins",
        t: "CI quick wins",
        pane: "w11:p1",
        ws: "w11",
        tab: "w11:t1",
        ctx: 22,
      }]);
      expect(prod.rotate).toEqual([{
        h: `omp:${idRotate}`,
        p: "big-omp",
        t: "Heavy session",
        pane: "w12:p1",
        ws: "w12",
        tab: "w12:t1",
        kind: "omp",
        mb: 20,
        max_mb: 20,
      }]);
      expect(prod.shells).toEqual([{
        pane: "w99:p1",
        ws: "w99",
        tab: "w99:t1",
        ws_label: "spare-shell",
        cwd: "/tmp/shell",
        fg_cwd: "/tmp/shell/sub",
        title: "zsh",
        closes_tab: true,
        closes_ws: true,
      }]);
      const k1 = prod.keep?.find((k) => k.h === `omp:${idKeep1}`);
      const k2 = prod.keep?.find((k) => k.h === `omp:${idKeep2}`);
      expect(k1?.t).toBe("HTTP 400 audit");
      expect(k1?.wt_why).toBe("reach_unknown");
      expect(k2?.t).toBe("Template sync");
      expect(k2?.why).toBe("working");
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
        deleteBranch: true, useTidy: true, skipGh: true, skipFetch: true,
      });

      expect(report.skipped).toEqual([]);
      expect(report.closed_handles).toEqual(["antigravity:idle0001-0000-0000-0000-000000000000"]);
      expect(report.removed_worktrees).toEqual([worktree]);
      expect(report.deleted_branches).toEqual([branch]);
      expect(report.pruned_trust_paths).toEqual([]);
      expect(existsSync(worktree)).toBe(false);
      expect(calls).toContainEqual(["moshi-hook", "chief", "tidy", "--idle", "1m", "--confirm", "antigravity:idle0001"]);
      expect(calls.some((c) => c.includes("--force") || c.includes("-D"))).toBe(false);
    });
  });

  test("refuses ambiguous UUIDv7 handle prefixes, forwards exact tidy_handle, and preserves unapproved siblings in --dry-run", () => {
    withTempDir((dir) => {
      const { worktree } = initTempRepoWithWorktree(dir, { branch: "feat/shared", mergedIntoMain: true });
      const idA = "01a2aa35-9be3-755b-a333-6084940df797";
      const idB = "01a2aa35-8cae-746e-9abf-3691f44d4639";

      const { env, calls } = makeMockEnv(dir, {
        agents: [
          { source: "omp", sessionId: idA, paneId: "w1:p1", status: "done" },
          { source: "omp", sessionId: idB, paneId: "w1:p2", status: "done" },
        ],
        tidy: [
          { handle: "omp:01a2aa35-9be3", source: "omp", sessionId: idA, paneId: "w1:p1", idleSeconds: 3600 },
          { handle: "omp:01a2aa35-8cae", source: "omp", sessionId: idB, paneId: "w1:p2", idleSeconds: 3600 },
        ],
        panes: [
          { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "omp", agent_status: "done", cwd: worktree },
          { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t2", agent: "omp", agent_status: "done", cwd: worktree },
        ],
      });

      // 1. Ambiguous 8-char prefix must be rejected without calling tidy --confirm
      const ambiguous = runCleanup(env, { handles: ["omp:01a2aa35"], skipGh: true, skipFetch: true });
      expect(ambiguous.closed_handles).toEqual([]);
      expect(ambiguous.skipped[0]?.reason).toMatch(/ambiguous/i);
      expect(calls.some((c) => c.includes("--confirm"))).toBe(false);

      // 2. Dry-run approving only idA must keep worktree because sibling idB still occupies w1:p2
      //    and Dec 26 audit marks idA wt_blocked while another pane shares the worktree.
      const dry = runCleanup(env, {
        handles: [`omp:${idA}`], worktrees: [worktree], dryRun: true, skipGh: true, skipFetch: true,
      });
      expect(dry.closed_handles).toEqual([]);
      expect(dry.removed_worktrees).toEqual([]);
      expect(dry.skipped.some((s) => s.kind === "worktree" && s.reason.includes("w1:p2"))).toBe(true);

      // 3. When idA is not sharing idB's worktree, live run passes exact tidy_handle (omp:01a2aa35-9be3), never 8-char omp:01a2aa35
      const { env: envSep, calls: callsSep } = makeMockEnv(dir, {
        agents: [
          { source: "omp", sessionId: idA, paneId: "w1:p1", status: "done" },
          { source: "omp", sessionId: idB, paneId: "w1:p2", status: "done" },
        ],
        tidy: [
          { handle: "omp:01a2aa35-9be3", source: "omp", sessionId: idA, paneId: "w1:p1", idleSeconds: 3600 },
          { handle: "omp:01a2aa35-8cae", source: "omp", sessionId: idB, paneId: "w1:p2", idleSeconds: 3600 },
        ],
        panes: [
          { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "omp", agent_status: "done", cwd: "/tmp/separate-a" },
          { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t2", agent: "omp", agent_status: "done", cwd: worktree },
        ],
      });
      const live = runCleanup(envSep, { handles: [`omp:${idA}`], useTidy: true, skipGh: true, skipFetch: true });
      expect(live.closed_handles).toEqual([`omp:${idA}`]);
      expect(callsSep).toContainEqual(["moshi-hook", "chief", "tidy", "--idle", "30m", "--confirm", "omp:01a2aa35-9be3"]);
    });
  });

  test("clean.ts forwards full handle to tidy --confirm when tidy_handle is absent", () => {
    withTempDir((dir) => {
      const idA = "01a2aa49-a47c-7779-ae66-d1905ad835fa";
      const { env, calls } = makeMockEnv(dir, {
        agents: [{ source: "omp", sessionId: idA, paneId: "w5:p1", status: "done" }],
        tidy: [{ paneId: "w5:p1", sessionId: idA, idleSeconds: 3600 }],
      });

      const report = runCleanup(env, { handles: [`omp:${idA}`], useTidy: true, skipGh: true, skipFetch: true });
      expect(report.closed_handles).toEqual([`omp:${idA}`]);
      expect(calls).toContainEqual(["moshi-hook", "chief", "tidy", "--idle", "30m", "--confirm", `omp:${idA}`]);
    });
  });

  test("handles sessionId null, missing, and empty rows safely in buildAuditReport and formatProdAudit", () => {
    withTempDir((dir) => {
      const merged = initTempRepoWithWorktree(join(dir, "merged"), { branch: "feat/sessionless-occ", mergedIntoMain: true });
      const { env } = makeMockEnv(dir, {
        agents: [
          { source: "antigravity", sessionId: "good0001-0000-0000-0000-000000000000", paneId: "w1:p1", tabId: "w1:t1", status: "done", project: "good-proj" },
          { source: "antigravity", sessionId: null, paneId: "w9:p1", tabId: "w9:t1", status: "idle", project: "pending-agent" },
          { source: "omp", paneId: "w9:p2", tabId: "w9:t2", status: "idle", project: "missing-id" },
          { source: "copilot", sessionId: "   ", status: "done", project: "empty-id" },
          null,
        ],
        tasks: {
          open: [],
          ended: [{ id: "t-done", handle: "antigravity:good0001", sessionId: "good0001-0000-0000-0000-000000000000", state: "finished" }],
        },
        panes: [
          { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "agy", agent_status: "done", cwd: "/tmp/good" },
          { pane_id: "w9:p1", workspace_id: "w9", tab_id: "w9:t1", agent: "agy", agent_status: "idle", cwd: merged.worktree },
          { pane_id: "w9:p2", workspace_id: "w9", tab_id: "w9:t2", agent: "omp", agent_status: "idle", cwd: "/tmp/missing" },
        ],
      });

      const full = buildAuditReport(env, { repos: [merged.primary], skipFetch: true, skipGh: true });
      expect(full.agents).toHaveLength(4);
      const byHandle = new Map(full.agents.map((a) => [a.handle, a]));

      const good = byHandle.get("antigravity:good0001-0000-0000-0000-000000000000");
      expect(good?.eligibility.candidate_close).toBe(true);
      expect(good?.eligibility.close_reason).toBe("ended_task");

      const nullRow = byHandle.get("antigravity@w9:p1");
      expect(nullRow?.session_id).toBeNull();
      expect(nullRow?.eligibility.protected).toBe(true);
      expect(nullRow?.eligibility.candidate_close).toBe(false);
      expect(nullRow?.eligibility.candidate_compact).toBe(false);
      expect(nullRow?.eligibility.candidate_rotate).toBe(false);
      expect(nullRow?.history.status).toBe("unknown");

      const missingRow = byHandle.get("omp@w9:p2");
      expect(missingRow?.session_id).toBeNull();
      expect(missingRow?.eligibility.protected).toBe(true);

      const emptyRow = byHandle.get("copilot:unknown");
      expect(emptyRow?.session_id).toBeNull();
      expect(emptyRow?.eligibility.protected).toBe(true);

      // Sessionless agent occupying merged worktree protects the worktree and is not treated as an idle shell
      expect(full.worktrees[0]?.occupants[0]?.handle).toBe("antigravity@w9:p1");
      expect(full.worktrees[0]?.eligibility.candidate_remove).toBe(false);
      expect(full.multiplexers.idle_shell_panes).toEqual([]);

      const prod = formatProdAudit(full);
      expect(prod.close).toEqual([{
        h: "antigravity:good0001-0000-0000-0000-000000000000",
        p: "good-proj",
        pane: "w1:p1",
        ws: "w1",
        tab: "w1:t1",
        why_close: "ended_task",
      }]);
      expect(prod.keep?.find((k) => k.h === "antigravity@w9:p1")?.why).toBe("no_session");
      expect(prod.keep?.find((k) => k.h === "antigravity@w9:p1")?.wt).toBe(merged.worktree);
      expect(prod.keep?.find((k) => k.h === "omp@w9:p2")?.why).toBe("no_session");
      expect(prod.keep?.find((k) => k.h === "copilot:unknown")?.why).toBe("no_session");
    });
  });

  test("runCleanup survives sessionId: null during initial audit and post-close re-fetch while protecting occupied worktrees", () => {
    withTempDir((dir) => {
      const freeWt = initTempRepoWithWorktree(join(dir, "free"), { branch: "feat/free", mergedIntoMain: true });
      const occWt = initTempRepoWithWorktree(join(dir, "occ"), { branch: "feat/occ", mergedIntoMain: true });
      let closedPane = false;
      const { env, calls } = makeMockEnv(dir, {
        agents: [
          { source: "antigravity", sessionId: "good0001-0000-0000-0000-000000000000", paneId: "w2:p1", tabId: "w2:t1", status: "done" },
          { source: "antigravity", sessionId: null, paneId: "w9:p1", tabId: "w9:t1", status: "idle" },
        ],
        tasks: {
          open: [],
          ended: [{ id: "t-done", handle: "antigravity:good0001", sessionId: "good0001-0000-0000-0000-000000000000", state: "finished" }],
        },
        workspaces: [
          { workspace_id: "w2", label: "done-ws", tab_count: 1, pane_count: 1 },
          { workspace_id: "w9", label: "pending-ws", tab_count: 1, pane_count: 1 },
        ],
        tabs: [
          { tab_id: "w2:t1", workspace_id: "w2", pane_count: 1 },
          { tab_id: "w9:t1", workspace_id: "w9", pane_count: 1 },
        ],
      });
      const origRun = env.run;
      env.run = (cmd, opts) => {
        if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "close" && cmd[3] === "w2:p1") {
          calls.push(cmd);
          closedPane = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "list") {
          const panes = [
            ...(closedPane ? [] : [{ pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1", agent: "agy", agent_status: "done", cwd: freeWt.worktree }]),
            { pane_id: "w9:p1", workspace_id: "w9", tab_id: "w9:t1", agent: "agy", agent_status: "idle", cwd: occWt.worktree },
          ];
          return { exitCode: 0, stdout: JSON.stringify({ result: { panes } }), stderr: "" };
        }
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "agents") {
          const items = [
            ...(closedPane ? [] : [{ source: "antigravity", sessionId: "good0001-0000-0000-0000-000000000000", paneId: "w2:p1", tabId: "w2:t1", status: "done" }]),
            { source: "antigravity", sessionId: null, paneId: "w9:p1", tabId: "w9:t1", status: "idle" },
          ];
          return { exitCode: 0, stdout: JSON.stringify({ local: { items } }), stderr: "" };
        }
        return origRun(cmd, opts);
      };

      const report = runCleanup(env, {
        handles: ["antigravity:good0001-0000-0000-0000-000000000000"],
        worktrees: [freeWt.worktree, occWt.worktree],
        deleteBranch: true,
        skipGh: true,
        skipFetch: true,
      });

      expect(report.closed_handles).toEqual(["antigravity:good0001-0000-0000-0000-000000000000"]);
      expect(report.closed_workspaces).toEqual(["w2"]);
      expect(report.removed_worktrees).toEqual([freeWt.worktree]);
      expect(report.deleted_branches).toEqual(["feat/free"]);
      expect(report.force_deleted_merged_branches).toEqual([]);
      expect(report.skipped).toEqual([{
        target: occWt.worktree,
        kind: "worktree",
        reason: "still occupied by pane(s): w9:p1",
      }]);
      expect(calls).toContainEqual(["herdr", "pane", "close", "w2:p1"]);
      expect(calls).toContainEqual(["herdr", "workspace", "close", "w2"]);
    });
  });

  test("clean.ts force-deletes branch with -D strictly when reachability is merged_pr", () => {
    withTempDir((dir) => {
      const squash = initTempRepoWithWorktree(join(dir, "squash"), { branch: "feat/squash-del", mergedIntoMain: false });
      const squashHead = git(squash.worktree, "rev-parse", "HEAD");
      writeFileSync(join(squash.primary, "squash.txt"), "squashed\n");
      git(squash.primary, "add", "squash.txt");
      git(squash.primary, "commit", "-m", "feat: squash merge (#99)");
      git(squash.primary, "push", "origin", "main");
      git(squash.primary, "fetch", "origin", "--prune");
      const mergeSha = git(squash.primary, "rev-parse", "HEAD");

      const { env, calls } = makeMockEnv(dir, {
        ghPrs: [{ number: 99, url: "https://github.com/org/repo/pull/99", headRefOid: squashHead, mergeCommit: { oid: mergeSha } }],
      });

      const report = runCleanup(env, {
        worktrees: [squash.worktree],
        deleteBranch: true,
        skipFetch: true,
      });

      expect(report.skipped).toEqual([]);
      expect(report.removed_worktrees).toEqual([squash.worktree]);
      expect(report.deleted_branches).toEqual(["feat/squash-del"]);
      expect(report.force_deleted_merged_branches).toEqual(["feat/squash-del"]);
      expect(calls).toContainEqual(["git", "-C", squash.primary, "branch", "-d", "feat/squash-del"]);
      expect(calls).toContainEqual(["git", "-C", squash.primary, "branch", "-D", "feat/squash-del"]);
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
