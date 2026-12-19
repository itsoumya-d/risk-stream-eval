import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EvaluatedSignal, SignalOutcome, StreamBatchReport } from "./gate.js";

export type RubricCheckKind = "mechanical" | "human";

export interface RubricCheck {
  id: string;
  description: string;
  weight: number;
  threshold: number;
  kind: RubricCheckKind;
}

export interface RubricSpec {
  version: string;
  passThreshold: number;
  maxRounds: number;
  checks: RubricCheck[];
}

export interface CheckFinding {
  checkId: string;
  passed: boolean;
  score: number;
  weight: number;
  kind: RubricCheckKind;
  detail: string;
}

export interface VerificationResult {
  score: number;
  passThreshold: number;
  passed: boolean;
  findings: CheckFinding[];
  humanIssues: string[];
}

export interface RepairLedgerEntry {
  round: number;
  batchId: string;
  scoreBefore: number;
  scoreAfter: number;
  passed: boolean;
  actionsTaken: string[];
  humanIssues: string[];
}

export interface RepairLoopResult {
  initialScore: number;
  finalScore: number;
  passed: boolean;
  roundsExecuted: number;
  report: StreamBatchReport;
  ledger: RepairLedgerEntry[];
  ledgerLines: string[];
  humanIssues: string[];
}

const OUTCOMES: SignalOutcome[] = [
  "AUTO_PUBLISHED",
  "REQUIRES_HUMAN_APPROVAL",
  "BLOCKED_UNGROUNDED",
  "BLOCKED_BUDGET",
];

function computeCounts(entries: EvaluatedSignal[]): Record<SignalOutcome, number> {
  const counts: Record<SignalOutcome, number> = {
    AUTO_PUBLISHED: 0,
    REQUIRES_HUMAN_APPROVAL: 0,
    BLOCKED_UNGROUNDED: 0,
    BLOCKED_BUDGET: 0,
  };
  for (const e of entries) {
    if (OUTCOMES.includes(e.outcome)) counts[e.outcome] += 1;
  }
  return counts;
}

function round6(n: number): number {
  return Number(n.toFixed(6));
}

export function computeReportDigest(report: StreamBatchReport): string {
  const canonical = JSON.stringify({
    batchId: report.batchId,
    country: report.country,
    materializedCount: report.materializedCount,
    totalCostUsd: report.totalCostUsd,
    entries: report.entries.map((e) => ({
      signalId: e.signalId,
      outcome: e.outcome,
      confidence: e.confidence,
      costUsd: e.costUsd,
      sourceUrl: e.sourceUrl,
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function loadRubric(rubricPath: string = join(process.cwd(), "rubric.json")): RubricSpec {
  if (!existsSync(rubricPath)) {
    throw new Error(`Rubric file not found: ${rubricPath}`);
  }
  const spec = JSON.parse(readFileSync(rubricPath, "utf8")) as RubricSpec;
  if (!Array.isArray(spec.checks) || spec.checks.length === 0) {
    throw new Error("Rubric must define a non-empty checks array.");
  }
  const totalWeight = spec.checks.reduce((acc, c) => acc + c.weight, 0);
  if (totalWeight !== 100) {
    throw new Error(`Rubric weights must sum to 100 (got ${totalWeight}).`);
  }
  return spec;
}

export function verifyReport(report: StreamBatchReport, rubric: RubricSpec): VerificationResult {
  const findings: CheckFinding[] = [];
  const humanIssues: string[] = [];
  const expectedCounts = computeCounts(report.entries);
  const expectedTotalCost = round6(report.entries.reduce((sum, e) => sum + (Number.isFinite(e.costUsd) ? Math.max(0, e.costUsd) : 0), 0));
  const expectedDigest = computeReportDigest(report);

  for (const check of rubric.checks) {
    let passed = false;
    let detail = "ok";
    switch (check.id) {
      case "country_format":
        passed = /^[a-z]{2}$/.test(report.country);
        if (!passed) detail = `country "${report.country}" must be lowercase 2-letter ISO code`;
        break;
      case "confidence_range":
        passed = report.entries.every((e) => Number.isFinite(e.confidence) && e.confidence >= 0 && e.confidence <= 1);
        if (!passed) detail = "one or more entry confidences lie outside [0, 1]";
        break;
      case "summary_consistency": {
        const countsOk = OUTCOMES.every((k) => report.outcomeCounts?.[k] === expectedCounts[k]);
        const costOk = Number.isFinite(report.totalCostUsd) && Math.abs(report.totalCostUsd - expectedTotalCost) < 1e-6;
        const countOk = report.materializedCount === report.entries.length;
        const budgetOk = Number.isFinite(report.budgetRemainingUsd) && report.budgetRemainingUsd >= 0;
        passed = countsOk && costOk && countOk && budgetOk;
        if (!passed) detail = "summary totals/counts/budget mismatch entries";
        break;
      }
      case "checkpoint_digest":
        passed = report.checkpointSha256 === expectedDigest;
        if (!passed) detail = "checkpointSha256 does not match canonical report digest";
        break;
      case "citation_grounded": {
        const ungrounded = report.entries.filter((e) => e.outcome === "AUTO_PUBLISHED" && !/^https:\/\/\S+/.test(e.sourceUrl?.trim() ?? ""));
        passed = ungrounded.length === 0;
        if (!passed) {
          detail = `AUTO_PUBLISHED entries missing https:// sourceUrl: ${ungrounded.map((e) => e.signalId).join(", ")}`;
          humanIssues.push(detail);
        }
        break;
      }
      default:
        passed = false;
        detail = `unknown rubric check: ${check.id}`;
        humanIssues.push(detail);
    }
    findings.push({ checkId: check.id, passed, score: passed ? check.weight : 0, weight: check.weight, kind: check.kind, detail });
  }

  const score = findings.reduce((sum, f) => sum + f.score, 0);
  return { score, passThreshold: rubric.passThreshold, passed: score >= rubric.passThreshold && humanIssues.length === 0, findings, humanIssues };
}

function applyMechanicalRepairs(input: StreamBatchReport): { repaired: StreamBatchReport; actions: string[] } {
  const actions: string[] = [];
  const cloned: StreamBatchReport = structuredClone(input);

  const normalizedCountry = (cloned.country ?? "").trim().toLowerCase();
  if (normalizedCountry !== cloned.country) {
    cloned.country = normalizedCountry;
    actions.push(`normalize_country:${normalizedCountry}`);
  }

  for (const entry of cloned.entries) {
    if (!Number.isFinite(entry.confidence)) {
      entry.confidence = 0;
      actions.push(`clamp_confidence:${entry.signalId}:0`);
    } else if (entry.confidence < 0 || entry.confidence > 1) {
      const next = Math.min(1, Math.max(0, entry.confidence));
      entry.confidence = next;
      actions.push(`clamp_confidence:${entry.signalId}:${next}`);
    }
  }

  const expectedCounts = computeCounts(cloned.entries);
  const expectedTotalCost = round6(cloned.entries.reduce((sum, e) => sum + (Number.isFinite(e.costUsd) ? Math.max(0, e.costUsd) : 0), 0));
  const countsMismatch = OUTCOMES.some((k) => cloned.outcomeCounts?.[k] !== expectedCounts[k]);
  if (countsMismatch || cloned.materializedCount !== cloned.entries.length || cloned.totalCostUsd !== expectedTotalCost || cloned.budgetRemainingUsd < 0) {
    cloned.outcomeCounts = expectedCounts;
    cloned.materializedCount = cloned.entries.length;
    cloned.totalCostUsd = expectedTotalCost;
    if (!Number.isFinite(cloned.budgetRemainingUsd) || cloned.budgetRemainingUsd < 0) cloned.budgetRemainingUsd = 0;
    actions.push("recompute_summary_fields");
  }

  const expectedDigest = computeReportDigest(cloned);
  if (cloned.checkpointSha256 !== expectedDigest) {
    cloned.checkpointSha256 = expectedDigest;
    actions.push("recompute_checkpoint_sha256");
  }

  return { repaired: cloned, actions };
}

export function repairReportLoop(
  input: StreamBatchReport,
  rubric: RubricSpec,
  options: { maxRounds?: number; ledgerPath?: string } = {},
): RepairLoopResult {
  const maxRounds = Math.min(3, Math.max(1, options.maxRounds ?? rubric.maxRounds ?? 3));
  let current = structuredClone(input);
  const initialCheck = verifyReport(current, rubric);
  const ledger: RepairLedgerEntry[] = [];
  const ledgerLines: string[] = [];

  if (options.ledgerPath) {
    mkdirSync(dirname(options.ledgerPath), { recursive: true });
  }

  let latestCheck = initialCheck;
  for (let round = 1; round <= maxRounds && !latestCheck.passed; round += 1) {
    const scoreBefore = latestCheck.score;
    const { repaired, actions } = applyMechanicalRepairs(current);
    current = repaired;
    latestCheck = verifyReport(current, rubric);
    const entry: RepairLedgerEntry = {
      round,
      batchId: current.batchId,
      scoreBefore,
      scoreAfter: latestCheck.score,
      passed: latestCheck.passed,
      actionsTaken: actions,
      humanIssues: latestCheck.humanIssues,
    };
    const line = JSON.stringify(entry);
    ledger.push(entry);
    ledgerLines.push(line);
    if (options.ledgerPath) {
      appendFileSync(options.ledgerPath, `${line}\n`, "utf8");
    }
    if (actions.length === 0) break;
  }

  return {
    initialScore: initialCheck.score,
    finalScore: latestCheck.score,
    passed: latestCheck.passed,
    roundsExecuted: ledger.length,
    report: current,
    ledger,
    ledgerLines,
    humanIssues: latestCheck.humanIssues,
  };
}
