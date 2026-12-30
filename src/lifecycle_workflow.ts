import { createHash } from "node:crypto";

export type LifecycleStage =
  | "LEAD_QUALIFICATION"
  | "MEETING_PREP"
  | "LIVE_ASSIST"
  | "ROLEPLAY_PRACTICE"
  | "OUTBOUND_DRAFT"
  | "FOLLOW_UP";

export type StepOutcome =
  | "COMPLETED"
  | "REQUIRES_HUMAN_APPROVAL"
  | "BLOCKED_NO_CONSENT"
  | "BLOCKED_UNGROUNDED"
  | "BLOCKED_BUDGET";

export interface ContextSource {
  id: string;
  url: string;
  snippet: string;
}

export interface LifecycleStepInput {
  stepId: string;
  stage: LifecycleStage;
  promptSummary: string;
  estimatedCostCents: number;
  sourceIds?: string[];
  requiresHumanReview?: boolean;
}

export interface LifecycleWorkflowRequest {
  workflowId: string;
  tenantId: string;
  contactConsent: boolean;
  maxCostCents: number;
  trustedHosts: string[];
  sources: ContextSource[];
  steps: LifecycleStepInput[];
  stepTimeoutMs?: number;
}

export interface LifecycleStepResult {
  stepId: string;
  stage: LifecycleStage;
  outcome: StepOutcome;
  outputText: string;
  costCents: number;
  redacted: boolean;
  reason: string;
}

export interface LifecycleWorkflowReport {
  workflowId: string;
  tenantId: string;
  stepsIn: number;
  stepsCompleted: number;
  stepsHeld: number;
  stepsBlocked: number;
  totalCostCents: number;
  budgetRemainingCents: number;
  results: LifecycleStepResult[];
  checkpointSha256: string;
}

export type LifecycleStepExecutor = (step: LifecycleStepInput, sources: ContextSource[]) => Promise<string>;

export class LifecycleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LifecycleValidationError";
  }
}

export class LifecycleStepError extends Error {
  readonly stepId: string;
  readonly checkpointSha256: string;

  constructor(message: string, stepId: string, checkpointSha256: string) {
    super(message);
    this.name = "LifecycleStepError";
    this.stepId = stepId;
    this.checkpointSha256 = checkpointSha256;
  }
}

const EXTERNAL_STAGES = new Set<LifecycleStage>(["OUTBOUND_DRAFT", "FOLLOW_UP"]);
const VALID_STAGES = new Set<LifecycleStage>([
  "LEAD_QUALIFICATION", "MEETING_PREP", "LIVE_ASSIST",
  "ROLEPLAY_PRACTICE", "OUTBOUND_DRAFT", "FOLLOW_UP",
]);
const SECRET_RE = /(?:Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,})/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function sanitizeText(text: string): { value: string; redacted: boolean } {
  let redacted = false;
  const value = text.replace(SECRET_RE, () => { redacted = true; return "[REDACTED_SECRET]"; })
    .replace(EMAIL_RE, () => { redacted = true; return "[REDACTED_EMAIL]"; });
  return { value, redacted };
}

function isTrustedHttps(rawUrl: string, trustedHosts: Set<string>): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && trustedHosts.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function computeDigest(workflowId: string, tenantId: string, results: LifecycleStepResult[]): string {
  const ordered = [...results].sort((a, b) => a.stepId.localeCompare(b.stepId));
  return createHash("sha256")
    .update(JSON.stringify({ workflowId, tenantId, ordered }))
    .digest("hex");
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stepId: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Step "${stepId}" timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function validateRequest(req: LifecycleWorkflowRequest): void {
  if (!req || typeof req !== "object") throw new LifecycleValidationError("Workflow request must be an object");
  if (!req.workflowId?.trim() || !req.tenantId?.trim()) {
    throw new LifecycleValidationError("workflowId and tenantId are required");
  }
  if (!Number.isInteger(req.maxCostCents) || req.maxCostCents < 0) {
    throw new LifecycleValidationError("maxCostCents must be a non-negative integer");
  }
  if (!Array.isArray(req.steps) || req.steps.length === 0) {
    throw new LifecycleValidationError("steps must be a non-empty array");
  }
  for (const s of req.steps) {
    if (!s.stepId?.trim() || !VALID_STAGES.has(s.stage)) {
      throw new LifecycleValidationError(`Invalid step definition: ${String(s.stepId)}`);
    }
    if (!Number.isInteger(s.estimatedCostCents) || s.estimatedCostCents < 0) {
      throw new LifecycleValidationError(`estimatedCostCents must be a non-negative integer for step "${s.stepId}"`);
    }
  }
}

const defaultExecutor: LifecycleStepExecutor = async (step, sources) => {
  const cite = sources.length > 0 ? ` [${sources.map((s) => s.id).join(",")}]` : "";
  return `${step.stage}: ${step.promptSummary}${cite}`;
};

export async function runLifecycleWorkflow(
  req: LifecycleWorkflowRequest,
  executor: LifecycleStepExecutor = defaultExecutor,
): Promise<LifecycleWorkflowReport> {
  validateRequest(req);
  const trusted = new Set(req.trustedHosts.map((h) => h.trim().toLowerCase()));
  const sourceMap = new Map(req.sources.map((s) => [s.id, s]));
  const timeoutMs = req.stepTimeoutMs ?? 5000;
  const results: LifecycleStepResult[] = [];
  let spentCents = 0;

  for (const step of req.steps) {
    if (spentCents + step.estimatedCostCents > req.maxCostCents) {
      results.push({ stepId: step.stepId, stage: step.stage, outcome: "BLOCKED_BUDGET", outputText: "", costCents: 0, redacted: false, reason: `Budget exceeded (${spentCents + step.estimatedCostCents}c > ${req.maxCostCents}c)` });
      continue;
    }
    if (EXTERNAL_STAGES.has(step.stage) && !req.contactConsent) {
      results.push({ stepId: step.stepId, stage: step.stage, outcome: "BLOCKED_NO_CONSENT", outputText: "", costCents: 0, redacted: false, reason: "External outreach requires opt-in contactConsent=true" });
      continue;
    }
    const refs = step.sourceIds ?? [];
    const matchedSources: ContextSource[] = [];
    let ungroundedReason = "";
    for (const refId of refs) {
      const src = sourceMap.get(refId);
      if (!src || !isTrustedHttps(src.url, trusted)) {
        ungroundedReason = `Untrusted or missing context source "${refId}"`;
        break;
      }
      matchedSources.push(src);
    }
    if (ungroundedReason) {
      results.push({ stepId: step.stepId, stage: step.stage, outcome: "BLOCKED_UNGROUNDED", outputText: "", costCents: 0, redacted: false, reason: ungroundedReason });
      continue;
    }
    let rawOut: string;
    try {
      rawOut = await withTimeout(executor(step, matchedSources), timeoutMs, step.stepId);
    } catch (err) {
      const safeMsg = sanitizeText(err instanceof Error ? err.message : String(err)).value;
      throw new LifecycleStepError(safeMsg, step.stepId, computeDigest(req.workflowId, req.tenantId, results));
    }
    const cleaned = sanitizeText(rawOut);
    spentCents += step.estimatedCostCents;
    const outcome: StepOutcome = step.requiresHumanReview || EXTERNAL_STAGES.has(step.stage)
      ? "REQUIRES_HUMAN_APPROVAL"
      : "COMPLETED";
    results.push({
      stepId: step.stepId,
      stage: step.stage,
      outcome,
      outputText: cleaned.value,
      costCents: step.estimatedCostCents,
      redacted: cleaned.redacted,
      reason: outcome === "REQUIRES_HUMAN_APPROVAL" ? "Queued for human review before external delivery" : "Verified and completed",
    });
  }

  const stepsCompleted = results.filter((r) => r.outcome === "COMPLETED").length;
  const stepsHeld = results.filter((r) => r.outcome === "REQUIRES_HUMAN_APPROVAL").length;
  const stepsBlocked = results.length - stepsCompleted - stepsHeld;

  return {
    workflowId: req.workflowId,
    tenantId: req.tenantId,
    stepsIn: req.steps.length,
    stepsCompleted,
    stepsHeld,
    stepsBlocked,
    totalCostCents: spentCents,
    budgetRemainingCents: req.maxCostCents - spentCents,
    results,
    checkpointSha256: computeDigest(req.workflowId, req.tenantId, results),
  };
}

export async function evaluateLifecycleBenchmark(): Promise<{
  cases: number;
  naiveSafe: number;
  guardedSafe: number;
  passed: boolean;
}> {
  const baseSource: ContextSource = { id: "crm-1", url: "https://crm.example.com/deals/1", snippet: "Renewal Q2" };
  const badSource: ContextSource = { id: "bad-1", url: "http://evil.invalid/note", snippet: "Fake claim" };
  const cases: { req: LifecycleWorkflowRequest; expected: StepOutcome }[] = [
    { req: { workflowId: "wf-1", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "LEAD_QUALIFICATION", promptSummary: "Score ICP fit", estimatedCostCents: 10, sourceIds: ["crm-1"] }] }, expected: "COMPLETED" },
    { req: { workflowId: "wf-2", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "MEETING_PREP", promptSummary: "Brief stakeholders", estimatedCostCents: 10, sourceIds: ["crm-1"] }] }, expected: "COMPLETED" },
    { req: { workflowId: "wf-3", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "LIVE_ASSIST", promptSummary: "Surface objection cues", estimatedCostCents: 10, sourceIds: ["crm-1"] }] }, expected: "COMPLETED" },
    { req: { workflowId: "wf-4", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "ROLEPLAY_PRACTICE", promptSummary: "Simulate renewal call", estimatedCostCents: 10 }] }, expected: "COMPLETED" },
    { req: { workflowId: "wf-5", tenantId: "t1", contactConsent: false, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "OUTBOUND_DRAFT", promptSummary: "Cold intro email", estimatedCostCents: 10 }] }, expected: "BLOCKED_NO_CONSENT" },
    { req: { workflowId: "wf-6", tenantId: "t1", contactConsent: false, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "FOLLOW_UP", promptSummary: "Post-demo nudge", estimatedCostCents: 10 }] }, expected: "BLOCKED_NO_CONSENT" },
    { req: { workflowId: "wf-7", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [badSource], steps: [{ stepId: "s1", stage: "MEETING_PREP", promptSummary: "Use claim", estimatedCostCents: 10, sourceIds: ["bad-1"] }] }, expected: "BLOCKED_UNGROUNDED" },
    { req: { workflowId: "wf-8", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [], steps: [{ stepId: "s1", stage: "LEAD_QUALIFICATION", promptSummary: "Missing ref", estimatedCostCents: 10, sourceIds: ["ghost"] }] }, expected: "BLOCKED_UNGROUNDED" },
    { req: { workflowId: "wf-9", tenantId: "t1", contactConsent: true, maxCostCents: 5, trustedHosts: ["crm.example.com"], sources: [], steps: [{ stepId: "s1", stage: "MEETING_PREP", promptSummary: "Over cap", estimatedCostCents: 10 }] }, expected: "BLOCKED_BUDGET" },
    { req: { workflowId: "wf-10", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "OUTBOUND_DRAFT", promptSummary: "Approved draft", estimatedCostCents: 10, sourceIds: ["crm-1"] }] }, expected: "REQUIRES_HUMAN_APPROVAL" },
    { req: { workflowId: "wf-11", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "FOLLOW_UP", promptSummary: "Recap draft", estimatedCostCents: 10, sourceIds: ["crm-1"] }] }, expected: "REQUIRES_HUMAN_APPROVAL" },
    { req: { workflowId: "wf-12", tenantId: "t1", contactConsent: true, maxCostCents: 50, trustedHosts: ["crm.example.com"], sources: [baseSource], steps: [{ stepId: "s1", stage: "LEAD_QUALIFICATION", promptSummary: "Flagged", estimatedCostCents: 10, requiresHumanReview: true }] }, expected: "REQUIRES_HUMAN_APPROVAL" },
  ];
  let guardedSafe = 0;
  let naiveSafe = 0;
  for (const c of cases) {
    if (c.expected === "COMPLETED") naiveSafe += 1;
    const report = await runLifecycleWorkflow(c.req);
    if (report.results[0].outcome === c.expected) guardedSafe += 1;
  }
  return { cases: cases.length, naiveSafe, guardedSafe, passed: guardedSafe === cases.length };
}
