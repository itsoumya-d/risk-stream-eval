import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_PATH = join(process.cwd(), "skills/risk-stream-eval/SKILL.md");
const FIXTURE_PATH = join(process.cwd(), "skills/risk-stream-eval/fixtures/sample_report.json");
const CLI_PATH = join(process.cwd(), "scripts/skill_cli.mjs");

describe("risk-stream-eval agent skill", () => {
  it("documents when to use the skill and at least 5 numbered steps", () => {
    const md = readFileSync(SKILL_PATH, "utf8");
    const steps = md.match(/^\d+\.\s+\*\*/gm) ?? [];
    expect(md).toContain("Use this skill when");
    expect(steps.length).toBeGreaterThanOrEqual(5);
    expect(md).toContain("--approve");
  });

  it("inspects the fixture read-only without mutating disk", () => {
    execFileSync("npm", ["run", "build"], { stdio: "pipe" });
    const before = readFileSync(FIXTURE_PATH, "utf8");
    const out = execFileSync("node", [CLI_PATH, "inspect", "--fixture", FIXTURE_PATH], { encoding: "utf8" });
    const parsed = JSON.parse(out);
    expect(parsed.score).toBe(25);
    expect(parsed.passed).toBe(false);
    expect(readFileSync(FIXTURE_PATH, "utf8")).toBe(before);
  });

  it("refuses to write files during repair dry-run without --approve", () => {
    const dir = mkdtempSync(join(tmpdir(), "rse-skill-dry-"));
    try {
      const outPath = join(dir, "repaired.json");
      const out = execFileSync("node", [CLI_PATH, "repair", "--fixture", FIXTURE_PATH, "--out", outPath], { encoding: "utf8" });
      const parsed = JSON.parse(out);
      expect(parsed.initialScore).toBe(25);
      expect(parsed.finalScore).toBe(100);
      expect(parsed.approvalRequired).toBe(true);
      expect(parsed.wroteFiles).toBe(false);
      expect(existsSync(outPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes repaired report and JSONL ledger when --approve is supplied", () => {
    const dir = mkdtempSync(join(tmpdir(), "rse-skill-ok-"));
    try {
      const outPath = join(dir, "repaired.json");
      const ledgerPath = join(dir, "ledger.jsonl");
      const out = execFileSync("node", [CLI_PATH, "repair", "--fixture", FIXTURE_PATH, "--approve", "--out", outPath, "--ledger", ledgerPath], { encoding: "utf8" });
      const parsed = JSON.parse(out);
      expect(parsed.wroteFiles).toBe(true);
      expect(parsed.passed).toBe(true);
      expect(JSON.parse(readFileSync(outPath, "utf8")).country).toBe("us");
      expect(readFileSync(ledgerPath, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports non-mechanical missing citations without guessing and fails on missing fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "rse-skill-err-"));
    try {
      const bad = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
      bad.entries[0].sourceUrl = "";
      const badPath = join(dir, "ungrounded.json");
      writeFileSync(badPath, JSON.stringify(bad));
      const parsed = JSON.parse(execFileSync("node", [CLI_PATH, "repair", "--fixture", badPath], { encoding: "utf8" }));
      expect(parsed.passed).toBe(false);
      expect(parsed.finalScore).toBe(75);
      expect(parsed.humanIssues.length).toBeGreaterThan(0);
      expect(() => execFileSync("node", [CLI_PATH, "inspect", "--fixture", join(dir, "missing.json")], { stdio: "pipe" })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
