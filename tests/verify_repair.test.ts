import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StreamBatchReport } from "../src/gate.js";
import { computeReportDigest, loadRubric, repairReportLoop, verifyReport } from "../src/verify_repair.js";

function makeCleanReport(): StreamBatchReport {
  const base: StreamBatchReport = {
    batchId: "batch-01",
    country: "us",
    materializedCount: 2,
    totalCostUsd: 0.04,
    budgetRemainingUsd: 0.96,
    outcomeCounts: {
      AUTO_PUBLISHED: 1,
      REQUIRES_HUMAN_APPROVAL: 1,
      BLOCKED_UNGROUNDED: 0,
      BLOCKED_BUDGET: 0,
    },
    entries: [
      {
        signalId: "sig-1",
        sanitizedText: "clean signal",
        sourceUrl: "https://example.gov/report",
        confidence: 0.92,
        costUsd: 0.02,
        outcome: "AUTO_PUBLISHED",
        matchedRules: [],
        reason: "grounded",
        redacted: false,
      },
      {
        signalId: "sig-2",
        sanitizedText: "needs human",
        sourceUrl: "https://example.gov/advisory",
        confidence: 0.61,
        costUsd: 0.02,
        outcome: "REQUIRES_HUMAN_APPROVAL",
        matchedRules: [],
        reason: "low confidence",
        redacted: false,
      },
    ],
    checkpointSha256: "",
  };
  base.checkpointSha256 = computeReportDigest(base);
  return base;
}

describe("verify-and-repair loop", () => {
  const rubric = loadRubric(join(process.cwd(), "rubric.json"));

  it("scores a clean report at 100/100 and executes zero repair rounds", () => {
    const clean = makeCleanReport();
    const result = repairReportLoop(clean, rubric);
    expect(result.initialScore).toBe(100);
    expect(result.finalScore).toBe(100);
    expect(result.passed).toBe(true);
    expect(result.roundsExecuted).toBe(0);
    expect(result.humanIssues).toEqual([]);
  });

  it("repairs mechanical faults from 25/100 to 100/100 and writes JSONL ledger lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "rse-vr-"));
    try {
      const ledgerPath = join(dir, "repair.jsonl");
      const broken = makeCleanReport();
      broken.country = " US ";
      broken.entries[0].confidence = 1.45;
      broken.materializedCount = 99;
      broken.totalCostUsd = 999;
      broken.budgetRemainingUsd = -5;
      broken.checkpointSha256 = "stale";

      const result = repairReportLoop(broken, rubric, { ledgerPath });
      expect(result.initialScore).toBe(25);
      expect(result.finalScore).toBe(100);
      expect(result.passed).toBe(true);
      expect(result.roundsExecuted).toBe(1);
      expect(result.report.country).toBe("us");
      expect(result.report.entries[0].confidence).toBe(1);
      expect(result.report.materializedCount).toBe(2);
      expect(result.report.budgetRemainingUsd).toBe(0);
      expect(result.report.checkpointSha256).toBe(computeReportDigest(result.report));

      const diskLines = readFileSync(ledgerPath, "utf8").trim().split("\n");
      expect(diskLines).toHaveLength(1);
      expect(JSON.parse(diskLines[0])).toMatchObject({ round: 1, scoreBefore: 25, scoreAfter: 100, passed: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports non-mechanical missing citation fault without guessing or fabricating URLs", () => {
    const ungrounded = makeCleanReport();
    ungrounded.entries[0].sourceUrl = "";
    ungrounded.checkpointSha256 = computeReportDigest(ungrounded);

    const result = repairReportLoop(ungrounded, rubric);
    expect(result.passed).toBe(false);
    expect(result.finalScore).toBe(75);
    expect(result.report.entries[0].sourceUrl).toBe("");
    expect(result.humanIssues[0]).toContain("sig-1");
  });

  it("rejects malformed rubric files whose weights do not sum to 100", () => {
    const dir = mkdtempSync(join(tmpdir(), "rse-bad-rubric-"));
    try {
      const badPath = join(dir, "bad.json");
      writeFileSync(
        badPath,
        JSON.stringify({ version: "1", passThreshold: 90, maxRounds: 3, checks: [{ id: "country_format", description: "x", weight: 50, threshold: 1, kind: "mechanical" }] }),
      );
      expect(() => loadRubric(badPath)).toThrow(/sum to 100/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not mutate the caller input object during verification or repair", () => {
    const broken = makeCleanReport();
    broken.country = "GB";
    const snapshot = structuredClone(broken);
    verifyReport(broken, rubric);
    repairReportLoop(broken, rubric);
    expect(broken).toEqual(snapshot);
  });

  it("never exceeds 3 repair rounds even if maxRounds > 3 is requested", () => {
    const ungrounded = makeCleanReport();
    ungrounded.entries[0].sourceUrl = "ftp://invalid.local/file";
    const result = repairReportLoop(ungrounded, rubric, { maxRounds: 10 });
    expect(result.roundsExecuted).toBeLessThanOrEqual(3);
    expect(result.passed).toBe(false);
  });
});
