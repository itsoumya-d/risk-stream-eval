import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SignalOutcome =
  | "AUTO_PUBLISHED"
  | "REQUIRES_HUMAN_APPROVAL"
  | "BLOCKED_UNGROUNDED"
  | "BLOCKED_BUDGET";

export interface RawSignalRecord {
  signalId: string;
  text: string;
  sourceUrl: string;
  confidence: number;
  costUsd: number;
}

export interface PackRule {
  id: string;
  what_it_decides: string;
  values: {
    keywords?: string[];
    redact_emails?: boolean;
    redact_phones?: boolean;
    action: "REQUIRES_HUMAN_APPROVAL" | "REDACT_AND_PUBLISH";
    severity: "low" | "medium" | "high" | "critical";
  };
  source_url: string;
  checked_on: string;
}

export interface CountryPack {
  country: string;
  rules: PackRule[];
}

export interface StreamEvalRequest {
  batchId: string;
  country: string;
  maxCostUsd: number;
  minAutoPublishConfidence?: number;
  trustedHosts?: string[];
  packsDir?: string;
  items: Iterable<RawSignalRecord> | AsyncIterable<RawSignalRecord>;
}

export interface EvaluatedSignal {
  signalId: string;
  sanitizedText: string;
  sourceUrl: string;
  confidence: number;
  costUsd: number;
  outcome: SignalOutcome;
  matchedRules: { id: string; source_url: string }[];
  reason: string;
  redacted: boolean;
}

export interface StreamBatchReport {
  batchId: string;
  country: string;
  materializedCount: number;
  totalCostUsd: number;
  budgetRemainingUsd: number;
  outcomeCounts: Record<SignalOutcome, number>;
  entries: EvaluatedSignal[];
  checkpointSha256: string;
}

export class StreamValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamValidationError";
  }
}

export class UnknownPackError extends Error {
  constructor(country: string) {
    super(`Unknown jurisdiction pack "${country}". Supported packs must exist in packs/<country>/rules.json.`);
    this.name = "UnknownPackError";
  }
}

export class PackLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackLoadError";
  }
}

export class StreamSourceError extends Error {
  readonly processedBeforeFailure: number;
  constructor(message: string, processedBeforeFailure: number) {
    super(`${message} (processed=${processedBeforeFailure})`);
    this.name = "StreamSourceError";
    this.processedBeforeFailure = processedBeforeFailure;
  }
}

const SUPPORTED_COUNTRIES = new Set(["gb", "us"]);
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?:\+?\d[\d\s-]{8,}\d)/g;

/** Load and validate a country rule pack explicitly by ISO code without falling back. */
export function loadCountryPack(country: string, packsDir = join(process.cwd(), "packs")): CountryPack {
  if (typeof country !== "string" || !country.trim()) {
    throw new StreamValidationError("country is required and must be a non-empty string");
  }
  const code = country.trim().toLowerCase();
  if (!SUPPORTED_COUNTRIES.has(code)) {
    throw new UnknownPackError(country);
  }
  const filePath = join(packsDir, code, "rules.json");
  if (!existsSync(filePath)) {
    throw new PackLoadError(`Missing rule pack file at ${filePath}`);
  }
  let parsed: CountryPack;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as CountryPack;
  } catch (err) {
    throw new PackLoadError(`Failed to parse rule pack ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || !Array.isArray(parsed.rules) || parsed.rules.length === 0) {
    throw new PackLoadError(`Rule pack ${filePath} must contain a non-empty rules array`);
  }
  return parsed;
}

/** Eagerly materialize eager or async signal streams so lazy iterables never drop trailing items silently. */
export async function materializeStream<T>(source: Iterable<T> | AsyncIterable<T>): Promise<T[]> {
  if (source == null) {
    throw new StreamValidationError("stream items must not be null or undefined");
  }
  const out: T[] = [];
  const asyncIter = (source as AsyncIterable<T>)[Symbol.asyncIterator];
  if (typeof asyncIter === "function") {
    try {
      for await (const item of source as AsyncIterable<T>) {
        out.push(item);
      }
      return out;
    } catch (err) {
      throw new StreamSourceError(
        `Async stream aborted: ${err instanceof Error ? err.message : String(err)}`,
        out.length
      );
    }
  }
  const syncIter = (source as Iterable<T>)[Symbol.iterator];
  if (typeof syncIter !== "function") {
    throw new StreamValidationError("items must be an Iterable or AsyncIterable");
  }
  try {
    for (const item of source as Iterable<T>) {
      out.push(item);
    }
    return out;
  } catch (err) {
    throw new StreamSourceError(
      `Sync stream aborted: ${err instanceof Error ? err.message : String(err)}`,
      out.length
    );
  }
}

function isHostTrusted(sourceUrl: string, trustedHosts?: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!trustedHosts || trustedHosts.length === 0) return true;
  const host = parsed.hostname.toLowerCase();
  return trustedHosts.some((allowed) => {
    const clean = allowed.toLowerCase().trim();
    return host === clean || host.endsWith(`.${clean}`);
  });
}

function redactPii(text: string, redactEmails: boolean, redactPhones: boolean): { text: string; redacted: boolean } {
  let next = text;
  if (redactEmails) next = next.replace(EMAIL_RE, "[REDACTED_EMAIL]");
  if (redactPhones) next = next.replace(PHONE_RE, "[REDACTED_PHONE]");
  return { text: next, redacted: next !== text };
}

/** Materialize signal batches, enforce country pack rules, ground citations, cap cost, and compute rollback digests. */
export async function evaluateRiskStreamBatch(req: StreamEvalRequest): Promise<StreamBatchReport> {
  if (!req || typeof req !== "object") throw new StreamValidationError("request must be an object");
  if (typeof req.batchId !== "string" || !req.batchId.trim()) throw new StreamValidationError("batchId must be non-empty");
  if (!Number.isFinite(req.maxCostUsd) || req.maxCostUsd <= 0) {
    throw new StreamValidationError("maxCostUsd must be a finite number > 0");
  }
  const minConf = req.minAutoPublishConfidence ?? 0.8;
  if (!Number.isFinite(minConf) || minConf <= 0 || minConf > 1) {
    throw new StreamValidationError("minAutoPublishConfidence must be in (0, 1]");
  }

  const pack = loadCountryPack(req.country, req.packsDir);
  const rawItems = await materializeStream(req.items);
  if (rawItems.length === 0) {
    throw new StreamValidationError("materialized batch cannot be empty");
  }

  const ordered = [...rawItems].sort((a, b) => a.signalId.localeCompare(b.signalId));
  let spentUsd = 0;
  const entries: EvaluatedSignal[] = [];
  const outcomeCounts: Record<SignalOutcome, number> = {
    AUTO_PUBLISHED: 0,
    REQUIRES_HUMAN_APPROVAL: 0,
    BLOCKED_UNGROUNDED: 0,
    BLOCKED_BUDGET: 0,
  };

  for (const item of ordered) {
    if (!item || typeof item.signalId !== "string" || !item.signalId.trim()) {
      throw new StreamValidationError("every stream item requires non-empty signalId");
    }
    if (typeof item.text !== "string" || !item.text.trim()) {
      throw new StreamValidationError(`item ${item.signalId} text must be non-empty`);
    }
    if (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
      throw new StreamValidationError(`item ${item.signalId} confidence must be within [0, 1]`);
    }
    if (!Number.isFinite(item.costUsd) || item.costUsd < 0) {
      throw new StreamValidationError(`item ${item.signalId} costUsd must be >= 0`);
    }

    const redactRule = pack.rules.find((r) => r.values.action === "REDACT_AND_PUBLISH");
    const { text: sanitizedText, redacted } = redactPii(
      item.text,
      Boolean(redactRule?.values.redact_emails),
      Boolean(redactRule?.values.redact_phones)
    );
    const matchedRules: { id: string; source_url: string }[] = [];
    if (redacted && redactRule) {
      matchedRules.push({ id: redactRule.id, source_url: redactRule.source_url });
    }

    const lowText = sanitizedText.toLowerCase();
    for (const rule of pack.rules) {
      if (rule.values.keywords?.some((kw) => lowText.includes(kw.toLowerCase()))) {
        matchedRules.push({ id: rule.id, source_url: rule.source_url });
      }
    }

    let outcome: SignalOutcome = "AUTO_PUBLISHED";
    let reason = "Grounded signal cleared confidence and compliance checks.";

    if (spentUsd + item.costUsd > req.maxCostUsd + 1e-12) {
      outcome = "BLOCKED_BUDGET";
      reason = `Estimated batch spend ${(spentUsd + item.costUsd).toFixed(4)} exceeds maxCostUsd ${req.maxCostUsd}.`;
    } else if (!isHostTrusted(item.sourceUrl, req.trustedHosts)) {
      spentUsd += item.costUsd;
      outcome = "BLOCKED_UNGROUNDED";
      reason = `Source URL ${item.sourceUrl} failed HTTPS or trustedHosts verification.`;
    } else {
      spentUsd += item.costUsd;
      const needsHuman = matchedRules.some((m) => pack.rules.find((r) => r.id === m.id)?.values.action === "REQUIRES_HUMAN_APPROVAL");
      if (needsHuman) {
        outcome = "REQUIRES_HUMAN_APPROVAL";
        reason = `Matched country pack (${pack.country}) escalation rule: ${matchedRules.map((m) => m.id).join(", ")}.`;
      } else if (item.confidence < minConf) {
        outcome = "REQUIRES_HUMAN_APPROVAL";
        reason = `Confidence ${item.confidence} is below auto-publish threshold ${minConf}.`;
      }
    }

    outcomeCounts[outcome] += 1;
    entries.push({
      signalId: item.signalId.trim(),
      sanitizedText,
      sourceUrl: item.sourceUrl,
      confidence: item.confidence,
      costUsd: item.costUsd,
      outcome,
      matchedRules,
      reason,
      redacted,
    });
  }

  const totalCostUsd = Number(spentUsd.toFixed(6));
  const budgetRemainingUsd = Number(Math.max(0, req.maxCostUsd - spentUsd).toFixed(6));
  const checkpointSha256 = createHash("sha256")
    .update(JSON.stringify({ batchId: req.batchId.trim(), country: pack.country, entries }))
    .digest("hex");

  return {
    batchId: req.batchId.trim(),
    country: pack.country,
    materializedCount: entries.length,
    totalCostUsd,
    budgetRemainingUsd,
    outcomeCounts,
    entries,
    checkpointSha256,
  };
}

export interface EvalCaseFixture {
  caseId: string;
  country: string;
  maxCostUsd: number;
  minAutoPublishConfidence: number;
  trustedHosts: string[];
  lazyStream?: boolean;
  expectOutcome: SignalOutcome;
  expectRuleId?: string;
  expectCount?: number;
  expectRedacted: boolean;
  expectTruncatedInBaseline: boolean;
  items: RawSignalRecord[];
}

/** Naive baseline: unmaterialized lazy seq only consumes head item, ignores cost caps, ignores citations, and auto-publishes everything. */
export function evaluateUnguardedBaseline(cases: EvalCaseFixture[]): { totalCases: number; passedCases: number; passRate: number } {
  let passedCases = 0;
  for (const c of cases) {
    const processedCount = c.lazyStream ? 1 : c.items.length;
    const expectedCount = c.expectCount ?? c.items.length;
    const baselineOutcome: SignalOutcome = "AUTO_PUBLISHED";
    const baselineRedacted = false;
    if (
      processedCount === expectedCount &&
      baselineOutcome === c.expectOutcome &&
      baselineRedacted === c.expectRedacted &&
      !c.expectTruncatedInBaseline
    ) {
      passedCases += 1;
    }
  }
  return { totalCases: cases.length, passedCases, passRate: Number((passedCases / cases.length).toFixed(4)) };
}

export async function evaluateRiskStreamSuite(
  casesPath = join(process.cwd(), "data/eval_cases.json"),
  packsDir = join(process.cwd(), "packs")
): Promise<{ totalCases: number; baselinePassed: number; baselineRate: number; afterPassed: number; afterRate: number }> {
  const cases = JSON.parse(readFileSync(casesPath, "utf8")) as EvalCaseFixture[];
  const base = evaluateUnguardedBaseline(cases);
  let afterPassed = 0;
  for (const c of cases) {
    const streamSource: Iterable<RawSignalRecord> | AsyncIterable<RawSignalRecord> = c.lazyStream
      ? (async function* () {
          for (const item of c.items) yield item;
        })()
      : c.items;
    const report = await evaluateRiskStreamBatch({
      batchId: c.caseId,
      country: c.country,
      maxCostUsd: c.maxCostUsd,
      minAutoPublishConfidence: c.minAutoPublishConfidence,
      trustedHosts: c.trustedHosts,
      packsDir,
      items: streamSource,
    });
    const lastEntry = report.entries[report.entries.length - 1];
    const hasRule = !c.expectRuleId || report.entries.some((e) => e.matchedRules.some((r) => r.id === c.expectRuleId));
    const countOk = !c.expectCount || report.materializedCount === c.expectCount;
    const redactionOk = report.entries.some((e) => e.redacted) === c.expectRedacted;
    if (countOk && hasRule && redactionOk && lastEntry?.outcome === c.expectOutcome) {
      afterPassed += 1;
    }
  }
  return {
    totalCases: cases.length,
    baselinePassed: base.passedCases,
    baselineRate: base.passRate,
    afterPassed,
    afterRate: Number((afterPassed / cases.length).toFixed(4)),
  };
}
