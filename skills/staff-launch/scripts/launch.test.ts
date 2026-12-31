import { describe, expect, it } from "bun:test";
import {
  assertTrustPathAllowed,
  checkAgentStateForRetry,
  hasExistingTaskForPane,
  isAllowedTrustPath,
  isHttp409Conflict,
  isTerminalResumeError,
  launchStaffAgent,
  loadTrustRoots,
  parseLaunchArgs,
  type CommandResult,
  type LaunchEnv,
} from "./launch";

const MODELS_OUTPUT = [
  "\r⠋ Fetching available models...\r",
  "gemini-helium-medium          Gemini Helium (Medium)",
  "gemini-helium-high            Gemini Helium (High)",
  "gemini-4-neon-high            Gemini Neon (High)",
  "gemini-4-carbon-high          Gemini Carbon (High)",
].join("\n");

const HOME = "/home/tester";

function makeFakeEnv(options: {
  files?: Record<string, string>;
  dirs?: string[];
  symlinks?: Record<string, string>;
  herdrSocketPath?: string;
  configPath?: string;
  startNowMs?: number;
  handler?: (cmd: string[], callIndex: number) => CommandResult | undefined;
}): {
  env: LaunchEnv;
  commands: string[][];
  sleeps: number[];
  advanceNow: (ms: number) => void;
} {
  const files = options.files ?? {};
  const dirs = new Set(options.dirs ?? []);
  const symlinks = options.symlinks ?? {};
  const commands: string[][] = [];
  const sleeps: number[] = [];
  let now = options.startNowMs ?? 1_700_000_000_000;

  const env: LaunchEnv = {
    homeDir: HOME,
    cwd: HOME,
    herdrSocketPath: options.herdrSocketPath,
    configPath: options.configPath,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    nowMs: () => now,
    exists: (p) => p in files || dirs.has(p) || p in symlinks,
    isDir: (p) => {
      const target = symlinks[p] ?? p;
      return dirs.has(target);
    },
    mkdir: (p) => {
      dirs.add(p);
    },
    realpath: (p) => {
      if (p in symlinks) return symlinks[p]!;
      return p;
    },
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p]!;
    },
    run: (cmd) => {
      const idx = commands.length;
      commands.push(cmd);
      const custom = options.handler?.(cmd, idx);
      if (custom) return custom;
      if (cmd[0] === "agy" && cmd[1] === "models") {
        return { exitCode: 0, stdout: MODELS_OUTPUT, stderr: "" };
      }
      if (cmd[0] === "git" && cmd[3] === "rev-parse") {
        return { exitCode: 128, stdout: "", stderr: "not a git repository" };
      }
      if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "list") {
        return { exitCode: 0, stdout: JSON.stringify({ result: { panes: [] } }), stderr: "" };
      }
      if (cmd[0] === "herdr" && cmd[1] === "workspace" && cmd[2] === "create") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: { workspace: { workspace_id: "w10" }, root_pane: { pane_id: "w10:p1" } },
          }),
          stderr: "",
        };
      }
      if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "run") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "get") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w10:p1", workspace_id: "w10", tab_id: "w10:t1", agent: "agy", agent_status: "blocked" } },
          }),
          stderr: "",
        };
      }
      if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "read") {
        return {
          exitCode: 0,
          stdout: "Do you trust this folder?\n> Yes, proceed\n  No, exit",
          stderr: "",
        };
      }
      if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "tasks") {
        return { exitCode: 0, stdout: JSON.stringify({ open: [], ended: [] }), stderr: "" };
      }
      if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "agents") {
        return { exitCode: 0, stdout: JSON.stringify({ local: { items: [] } }), stderr: "" };
      }
      if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  return {
    env,
    commands,
    sleeps,
    advanceNow: (ms) => {
      now += ms;
    },
  };
}

describe("parseLaunchArgs --add-dir", () => {
  it("parses repeatable --add-dir flags in order", () => {
    const parsed = parseLaunchArgs([
      "--dir",
      "/home/tester/Workspace/app",
      "--add-dir",
      "/home/tester/Workspace/shared",
      "--add-dir",
      "/home/tester/Workspace/infra",
      "--model",
      "gemini-helium-high",
      "--task",
      "Check contract",
    ]);
    expect(parsed.addDirs).toEqual(["/home/tester/Workspace/shared", "/home/tester/Workspace/infra"]);
  });

  it("rejects empty or whitespace-only --add-dir values", () => {
    expect(() =>
      parseLaunchArgs(["--dir", "/tmp", "--add-dir", "", "--model", "gemini-helium-high", "--task", "x"]),
    ).toThrow("--add-dir requires a non-empty directory path");
    expect(() =>
      parseLaunchArgs(["--dir", "/tmp", "--add-dir", "   ", "--model", "gemini-helium-high", "--task", "x"]),
    ).toThrow("--add-dir requires a non-empty directory path");
  });

  it("rejects missing --add-dir value", () => {
    expect(() =>
      parseLaunchArgs(["--dir", "/tmp", "--model", "gemini-helium-high", "--task", "x", "--add-dir"]),
    ).toThrow();
  });
});

describe("trust_roots loading and validation", () => {
  const cfgPath = `${HOME}/.moshi/chief/chief-staff.json`;

  it("defaults safely to [~/.herdr/worktrees] when config file is missing", () => {
    const { env } = makeFakeEnv({});
    expect(loadTrustRoots(HOME, env)).toEqual([`${HOME}/.herdr/worktrees`]);
    expect(isAllowedTrustPath(`${HOME}/.herdr/worktrees/app/feat`, HOME, env)).toBe(true);
    expect(isAllowedTrustPath(`${HOME}/Workspace/app`, HOME, env)).toBe(false);
  });

  it("defaults safely to [~/.herdr/worktrees] when trust_roots key is absent", () => {
    const { env } = makeFakeEnv({
      files: { [cfgPath]: JSON.stringify({ idle: "30m" }) },
    });
    expect(loadTrustRoots(HOME, env)).toEqual([`${HOME}/.herdr/worktrees`]);
  });

  it("loads custom trust_roots with ~/ expansion and deduplication", () => {
    const { env } = makeFakeEnv({
      files: {
        [cfgPath]: JSON.stringify({
          trust_roots: ["~/Workspace", `${HOME}/Workspace`, "~/.herdr/worktrees"],
        }),
      },
    });
    expect(loadTrustRoots(HOME, env)).toEqual([`${HOME}/Workspace`, `${HOME}/.herdr/worktrees`]);
  });

  it("treats explicit empty trust_roots as fail-closed", () => {
    const { env } = makeFakeEnv({
      files: { [cfgPath]: JSON.stringify({ trust_roots: [] }) },
    });
    expect(loadTrustRoots(HOME, env)).toEqual([]);
    expect(isAllowedTrustPath(`${HOME}/.herdr/worktrees/app/feat`, HOME, env)).toBe(false);
    expect(() => assertTrustPathAllowed("dir", `${HOME}/Workspace/app`, HOME, env)).toThrow(
      "no trust_roots configured",
    );
  });

  it("rejects roots themselves, sibling prefixes, and symlink escapes", () => {
    const { env } = makeFakeEnv({
      files: {
        [cfgPath]: JSON.stringify({
          trust_roots: [`${HOME}/Workspace`, `${HOME}/.herdr/worktrees`],
        }),
      },
      dirs: [`${HOME}/Workspace`, `${HOME}/Workspace/app`, `${HOME}/Workspace-evil/app`, "/etc"],
      symlinks: { [`${HOME}/Workspace/escape`]: "/etc" },
    });
    expect(isAllowedTrustPath(`${HOME}/Workspace`, HOME, env)).toBe(false);
    expect(isAllowedTrustPath(`${HOME}/Workspace-evil/app`, HOME, env)).toBe(false);
    expect(isAllowedTrustPath(`${HOME}/Workspace/escape`, HOME, env)).toBe(false);
    expect(isAllowedTrustPath(`${HOME}/Workspace/escape/passwd`, HOME, env)).toBe(false);
    expect(isAllowedTrustPath(`${HOME}/Workspace/app`, HOME, env)).toBe(true);
  });

  it("rejects invalid JSON, non-array, empty entries, relative paths, ~, and /", () => {
    const badConfigs = [
      "{bad json",
      JSON.stringify([]),
      JSON.stringify({ trust_roots: `${HOME}/Workspace` }),
      JSON.stringify({ trust_roots: [""] }),
      JSON.stringify({ trust_roots: ["relative/path"] }),
      JSON.stringify({ trust_roots: ["~"] }),
      JSON.stringify({ trust_roots: ["/"] }),
    ];
    for (const content of badConfigs) {
      const { env } = makeFakeEnv({ files: { [cfgPath]: content } });
      expect(() => loadTrustRoots(HOME, env)).toThrow();
    }
  });
});

describe("launchStaffAgent --add-dir integration", () => {
  const cfgPath = `${HOME}/.moshi/chief/chief-staff.json`;
  const configJson = JSON.stringify({
    trust_roots: [`${HOME}/Workspace`, `${HOME}/.herdr/worktrees`],
  });

  it("emits deduplicated quoted --add-dir flags in dry-run plan", async () => {
    const { env, commands } = makeFakeEnv({
      files: { [cfgPath]: configJson },
      dirs: [`${HOME}/Workspace/app`, `${HOME}/Workspace/shared`, `${HOME}/Workspace/infra repo`],
    });
    const parsed = parseLaunchArgs([
      "--dir",
      `${HOME}/Workspace/app`,
      "--add-dir",
      `${HOME}/Workspace/shared`,
      "--add-dir",
      `${HOME}/Workspace/shared`,
      "--add-dir",
      `${HOME}/Workspace/infra repo`,
      "--model",
      "gemini-4-neon-high",
      "--task",
      "Audit coupled repos",
      "--trust",
      "--dry-run",
    ]);

    const res = await launchStaffAgent(parsed, env);
    expect(res.dry_run).toBe(true);
    expect(res.add_dirs).toEqual([`${HOME}/Workspace/shared`, `${HOME}/Workspace/infra repo`]);
    const paneRun = res.commands?.find((c) => c[0] === "herdr" && c[1] === "pane" && c[2] === "run");
    expect(paneRun?.[4]).toBe(
      `agy --model 'gemini-4-neon-high' --add-dir '${HOME}/Workspace/shared' --add-dir '${HOME}/Workspace/infra repo'`,
    );
    expect(commands.some((c) => c[0] === "herdr" && c[1] === "workspace" && c[2] === "create")).toBe(false);
  });

  it("refuses --add-dir outside trust_roots or via symlink escape before any mutation", async () => {
    const { env, commands } = makeFakeEnv({
      files: { [cfgPath]: configJson },
      dirs: [`${HOME}/Workspace/app`, `${HOME}/Outside/repo`, "/etc"],
      symlinks: { [`${HOME}/Workspace/linked-etc`]: "/etc" },
    });

    const outsideArgs = parseLaunchArgs([
      "--dir",
      `${HOME}/Workspace/app`,
      "--add-dir",
      `${HOME}/Outside/repo`,
      "--model",
      "gemini-helium-high",
      "--task",
      "Test",
      "--trust",
    ]);
    await expect(launchStaffAgent(outsideArgs, env)).rejects.toThrow("--trust refused for add-dir");

    const symlinkArgs = parseLaunchArgs([
      "--dir",
      `${HOME}/Workspace/app`,
      "--add-dir",
      `${HOME}/Workspace/linked-etc`,
      "--model",
      "gemini-helium-high",
      "--task",
      "Test",
      "--trust",
    ]);
    await expect(launchStaffAgent(symlinkArgs, env)).rejects.toThrow("--trust refused for add-dir");
    expect(commands.some((c) => c[0] === "herdr" && c[1] === "workspace")).toBe(false);
  });

  it("rejects non-existent or non-directory --add-dir", async () => {
    const { env } = makeFakeEnv({
      files: { [cfgPath]: configJson, [`${HOME}/Workspace/file.txt`]: "hi" },
      dirs: [`${HOME}/Workspace/app`],
    });

    const missing = parseLaunchArgs([
      "--dir",
      `${HOME}/Workspace/app`,
      "--add-dir",
      `${HOME}/Workspace/nope`,
      "--model",
      "gemini-helium-high",
      "--task",
      "Test",
    ]);
    await expect(launchStaffAgent(missing, env)).rejects.toThrow("does not exist or is not a directory");

    const fileTarget = parseLaunchArgs([
      "--dir",
      `${HOME}/Workspace/app`,
      "--add-dir",
      `${HOME}/Workspace/file.txt`,
      "--model",
      "gemini-helium-high",
      "--task",
      "Test",
    ]);
    await expect(launchStaffAgent(fileTarget, env)).rejects.toThrow("does not exist or is not a directory");
  });
});

describe("HTTP 409 helpers", () => {
  it("recognizes HTTP 409 errors without matching unrelated numbers", () => {
    expect(isHttp409Conflict("Error: gateway returned HTTP 409")).toBe(true);
    expect(isHttp409Conflict("409 Conflict: agent transitioning")).toBe(true);
    expect(isHttp409Conflict('{"status":409,"error":"conflict"}')).toBe(true);
    expect(isHttp409Conflict("status code: 409")).toBe(true);
    expect(isHttp409Conflict("failed at line 409")).toBe(false);
    expect(isHttp409Conflict("pane 409 not found")).toBe(false);
  });

  it("identifies terminal conflict errors that must never be retried", () => {
    expect(isTerminalResumeError("HTTP 409: agent already has a session")).toBe(true);
    expect(isTerminalResumeError("HTTP 409: agent already has an open task")).toBe(true);
    expect(isTerminalResumeError("HTTP 409: agent is working")).toBe(true);
    expect(isTerminalResumeError("HTTP 409: screen is not a trust prompt")).toBe(true);
    expect(isTerminalResumeError("HTTP 409: unknown outcome")).toBe(true);
    expect(isTerminalResumeError("HTTP 409: agent not ready yet")).toBe(false);
  });

  it("checks tasks JSON for open or recently started tasks on the pane", () => {
    const empty = JSON.stringify({ open: [], ended: [] });
    expect(hasExistingTaskForPane(empty, "w10:p1", "herdr:default#w10:p1", "herdr:default", 100)).toEqual({
      valid: true,
      found: false,
    });

    const openMatch = JSON.stringify({
      open: [{ id: "t9", handle: "antigravity:abc", paneId: "w10:p1", mux: "herdr:default", state: "running" }],
      ended: [],
    });
    expect(hasExistingTaskForPane(openMatch, "w10:p1", "herdr:default#w10:p1", "herdr:default", 100).found).toBe(true);

    const oldEnded = JSON.stringify({
      open: [],
      ended: [{ id: "t1", paneId: "w10:p1", mux: "herdr:default", state: "finished", startedAt: 50 }],
    });
    expect(hasExistingTaskForPane(oldEnded, "w10:p1", "herdr:default#w10:p1", "herdr:default", 100).found).toBe(false);

    const recentEnded = JSON.stringify({
      open: [],
      ended: [{ id: "t2", paneId: "w10:p1", mux: "herdr:default", state: "failed", startedAt: 105 }],
    });
    expect(hasExistingTaskForPane(recentEnded, "w10:p1", "herdr:default#w10:p1", "herdr:default", 100).found).toBe(
      true,
    );

    expect(hasExistingTaskForPane("not json", "w10:p1", "herdr:default#w10:p1", "herdr:default", 100).valid).toBe(
      false,
    );
  });

  it("checks agents JSON safely for retry eligibility", () => {
    expect(
      checkAgentStateForRetry(JSON.stringify({ local: { items: [] } }), "w10:p1", "herdr:default", null, true).safe,
    ).toBe(true);
    expect(
      checkAgentStateForRetry(
        JSON.stringify({ local: { items: [{ mux: "herdr:default", paneId: "w10:p1", status: "working" }] } }),
        "w10:p1",
        "herdr:default",
        null,
        true,
      ).safe,
    ).toBe(false);
    expect(
      checkAgentStateForRetry(
        JSON.stringify({
          local: { items: [{ mux: "herdr:default", paneId: "w10:p1", status: "idle", sessionId: "sess-1" }] },
        }),
        "w10:p1",
        "herdr:default",
        null,
        true,
      ).safe,
    ).toBe(false);
    expect(
      checkAgentStateForRetry(
        JSON.stringify({ local: { items: [{ mux: "herdr:default", paneId: "w10:p1", status: "blocked" }] } }),
        "w10:p1",
        "herdr:default",
        null,
        false,
      ).safe,
    ).toBe(false);
    expect(checkAgentStateForRetry("{bad", "w10:p1", "herdr:default", null, true).safe).toBe(false);
  });
});

describe("launchStaffAgent --resume HTTP 409 retry handling", () => {
  const cfgPath = `${HOME}/.moshi/chief/chief-staff.json`;
  const baseArgs = [
    "--dir",
    `${HOME}/Workspace/app`,
    "--model",
    "gemini-helium-high",
    "--task",
    "Run check",
    "--trust",
  ];
  const baseFiles = {
    [cfgPath]: JSON.stringify({ trust_roots: [`${HOME}/Workspace`] }),
  };
  const baseDirs = [`${HOME}/Workspace/app`];

  it("retries transient HTTP 409 after verifying safe state and succeeds", async () => {
    let resumeCalls = 0;
    const { env, sleeps, commands } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          if (resumeCalls <= 2) {
            return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict: agent starting" };
          }
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        return undefined;
      },
    });

    const result = await launchStaffAgent(parseLaunchArgs(baseArgs), env, { pollIntervalMs: 1 });
    expect(result.handle).toBe("herdr:default#w10:p1");
    expect(result.resume_attempts).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(commands.filter((c) => c[0] === "moshi-hook" && c[2] === "tasks").length).toBe(2);
    expect(commands.filter((c) => c[0] === "moshi-hook" && c[2] === "agents").length).toBe(2);
  });

  it("stops after bounded retries when HTTP 409 persists", async () => {
    let resumeCalls = 0;
    const { env, sleeps } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict: busy transitioning" };
        }
        return undefined;
      },
    });

    await expect(launchStaffAgent(parseLaunchArgs(baseArgs), env, { pollIntervalMs: 1 })).rejects.toThrow(
      "after 5 attempt(s) with persistent HTTP 409",
    );
    expect(resumeCalls).toBe(5);
    expect(sleeps).toEqual([500, 1000, 1500, 2000]);
  });

  it("never retries terminal HTTP 409 or non-409 errors", async () => {
    for (const msg of [
      "HTTP 409: agent already has a session",
      "HTTP 409: screen is not a trust prompt",
      "HTTP 500: internal server error",
    ]) {
      let resumeCalls = 0;
      const { env, sleeps } = makeFakeEnv({
        files: baseFiles,
        dirs: baseDirs,
        handler: (cmd) => {
          if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
            resumeCalls += 1;
            return { exitCode: 1, stdout: "", stderr: msg };
          }
          return undefined;
        },
      });
      await expect(launchStaffAgent(parseLaunchArgs(baseArgs), env, { pollIntervalMs: 1 })).rejects.toThrow(msg);
      expect(resumeCalls).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });

  it("aborts retry if tasks --json shows an open task (never double-sends)", async () => {
    let resumeCalls = 0;
    const { env } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict" };
        }
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "tasks") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              open: [{ id: "t42", paneId: "w10:p1", mux: "herdr:default", state: "running" }],
              ended: [],
            }),
            stderr: "",
          };
        }
        return undefined;
      },
    });

    await expect(launchStaffAgent(parseLaunchArgs(baseArgs), env, { pollIntervalMs: 1 })).rejects.toThrow(
      "open task t42 already exists",
    );
    expect(resumeCalls).toBe(1);
  });

  it("aborts retry when tasks --json or agents --json fails (fail-closed)", async () => {
    let resumeCalls = 0;
    const { env } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict" };
        }
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "tasks") {
          return { exitCode: 1, stdout: "", stderr: "daemon down" };
        }
        return undefined;
      },
    });

    await expect(launchStaffAgent(parseLaunchArgs(baseArgs), env, { pollIntervalMs: 1 })).rejects.toThrow(
      "unable to verify tasks state",
    );
    expect(resumeCalls).toBe(1);
  });

  it("aborts retry if Herdr shows pane working or new agent_session", async () => {
    let resumeCalls = 0;
    let getCalls = 0;
    const { env } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict" };
        }
        if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "get") {
          getCalls += 1;
          const pane =
            getCalls === 1
              ? { pane_id: "w10:p1", workspace_id: "w10", tab_id: "w10:t1", agent: "agy", agent_status: "blocked" }
              : {
                  pane_id: "w10:p1",
                  workspace_id: "w10",
                  tab_id: "w10:t1",
                  agent: "agy",
                  agent_status: "idle",
                  agent_session: { value: "new-session-id" },
                };
          return { exitCode: 0, stdout: JSON.stringify({ result: { pane } }), stderr: "" };
        }
        return undefined;
      },
    });

    await expect(launchStaffAgent(parseLaunchArgs(baseArgs), env, { pollIntervalMs: 1 })).rejects.toThrow(
      "pane already acquired session 'new-session-id'",
    );
    expect(resumeCalls).toBe(1);
  });

  it("aborts retry without bypassing trust prompt when --trust is not set", async () => {
    let resumeCalls = 0;
    let readCalls = 0;
    const { env } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict" };
        }
        if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "get") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                pane: { pane_id: "w10:p1", workspace_id: "w10", tab_id: "w10:t1", agent: "agy", agent_status: "idle" },
              },
            }),
            stderr: "",
          };
        }
        if (cmd[0] === "herdr" && cmd[1] === "pane" && cmd[2] === "read") {
          readCalls += 1;
          return {
            exitCode: 0,
            stdout:
              readCalls === 1
                ? "ctx 100%\n>"
                : "Do you trust this folder?\n> Yes, proceed\n  No, exit",
            stderr: "",
          };
        }
        return undefined;
      },
    });

    const noTrustArgs = baseArgs.filter((a) => a !== "--trust");
    await expect(launchStaffAgent(parseLaunchArgs(noTrustArgs), env, { pollIntervalMs: 1 })).rejects.toThrow(
      "without --trust",
    );
    expect(resumeCalls).toBe(1);
  });

  it("respects --timeout-ms budget before sleeping for a 409 retry", async () => {
    let resumeCalls = 0;
    const { env, sleeps } = makeFakeEnv({
      files: baseFiles,
      dirs: baseDirs,
      handler: (cmd) => {
        if (cmd[0] === "moshi-hook" && cmd[1] === "chief" && cmd[2] === "launch") {
          resumeCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "HTTP 409 Conflict" };
        }
        return undefined;
      },
    });

    await expect(
      launchStaffAgent(parseLaunchArgs([...baseArgs, "--timeout-ms", "200"]), env, { pollIntervalMs: 1 }),
    ).rejects.toThrow("retry budget exceeded timeout (200ms)");
    expect(resumeCalls).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
