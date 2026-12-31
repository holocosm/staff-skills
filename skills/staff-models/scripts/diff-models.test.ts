import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  defaultSnapshotPath,
  diffModels,
  parseAgyModelsOutput,
  parseDiffArgs,
  parseSnapshot,
  runDiff,
  type DiffEnv,
} from "./diff-models";

const SAMPLE_SNAPSHOT = {
  schema_version: 1,
  snapshot_date: "2026-12-31",
  models: [
    { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
    { id: "gemini-helium-high", label: "Gemini Helium (High)" },
    { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
  ],
};

describe("parseDiffArgs", () => {
  it("parses --snapshot, --dry-run, and --pretty", () => {
    const parsed = parseDiffArgs(["--snapshot", "/tmp/snap.json", "--dry-run", "--pretty"]);
    expect(parsed).toEqual({ snapshot: "/tmp/snap.json", dryRun: true, pretty: true, help: false });
  });

  it("rejects empty --snapshot and unknown flags", () => {
    expect(() => parseDiffArgs(["--snapshot", "  "])).toThrow("--snapshot requires a non-empty file path");
    expect(() => parseDiffArgs(["--bogus"])).toThrow();
  });
});

describe("parseAgyModelsOutput", () => {
  it("strips ANSI spinners and deduplicates IDs", () => {
    const raw = [
      "\r\x1b[36m⠋\x1b[0m Fetching available models...\r",
      "gemini-helium-high            Gemini Helium (High)",
      "gemini-helium-high            Gemini Helium (High)",
      "gemini-4-neon-high\tGemini Neon (High)",
    ].join("\n");
    expect(parseAgyModelsOutput(raw)).toEqual([
      { id: "gemini-helium-high", label: "Gemini Helium (High)" },
      { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
    ]);
  });
});

describe("parseSnapshot", () => {
  it("validates snapshot structure and rejects duplicate IDs", () => {
    expect(parseSnapshot(JSON.stringify(SAMPLE_SNAPSHOT), "snap.json").models.length).toBe(3);
    expect(() => parseSnapshot("{invalid", "snap.json")).toThrow("Invalid JSON");
    expect(() => parseSnapshot(JSON.stringify({ models: [] }), "snap.json")).toThrow("snapshot_date");
    expect(() =>
      parseSnapshot(
        JSON.stringify({
          snapshot_date: "2026-12-31",
          models: [
            { id: "a", label: "A" },
            { id: "a", label: "A2" },
          ],
        }),
        "snap.json",
      ),
    ).toThrow("duplicate model id");
  });
});

describe("diffModels and runDiff", () => {
  it("reports drift: false when snapshot matches live models", () => {
    const res = diffModels(SAMPLE_SNAPSHOT, [...SAMPLE_SNAPSHOT.models], "/snap.json", true);
    expect(res).toEqual({
      snapshot_path: "/snap.json",
      snapshot_date: "2026-12-31",
      added: [],
      removed: [],
      label_changed: [],
      unchanged_count: 3,
      drift: false,
      dry_run: true,
    });
  });

  it("detects added, removed, and relabeled models sorted by id", () => {
    const live = [
      { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
      { id: "gemini-helium-high", label: "Gemini Helium v2 (High)" },
      { id: "gemini-5-alpha", label: "Gemini 5 Alpha" },
    ];
    const res = diffModels(SAMPLE_SNAPSHOT, live, "/snap.json", false);
    expect(res.drift).toBe(true);
    expect(res.added).toEqual([{ id: "gemini-5-alpha", label: "Gemini 5 Alpha" }]);
    expect(res.removed).toEqual([{ id: "gemini-4-neon-high", label: "Gemini Neon (High)" }]);
    expect(res.label_changed).toEqual([
      { id: "gemini-helium-high", before: "Gemini Helium (High)", after: "Gemini Helium v2 (High)" },
    ]);
    expect(res.unchanged_count).toBe(1);
  });

  it("fails cleanly when agy models exits non-zero or returns no models", () => {
    const envFail: DiffEnv = {
      cwd: "/tmp",
      readFile: () => JSON.stringify(SAMPLE_SNAPSHOT),
      run: () => ({ exitCode: 1, stdout: "", stderr: "network error" }),
    };
    expect(() => runDiff(parseDiffArgs(["--snapshot", "snap.json"]), envFail)).toThrow("exit 1");

    const envEmpty: DiffEnv = {
      cwd: "/tmp",
      readFile: () => JSON.stringify(SAMPLE_SNAPSHOT),
      run: () => ({ exitCode: 0, stdout: "Fetching...\n", stderr: "" }),
    };
    expect(() => runDiff(parseDiffArgs(["--snapshot", "snap.json"]), envEmpty)).toThrow("no parseable model IDs");
  });

  it("loads the bundled models-snapshot.json cleanly", () => {
    const path = defaultSnapshotPath();
    const raw = readFileSync(path, "utf8");
    const snap = parseSnapshot(raw, path);
    expect(snap.snapshot_date).toBe("2026-12-31");
    expect(snap.models.length).toBe(23);
  });
});
