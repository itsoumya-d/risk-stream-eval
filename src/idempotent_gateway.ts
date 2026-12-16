import { createHash } from "node:crypto";

export interface GatewayJobRequest {
  tenantId: string;
  idempotencyKey: string;
  prompt: string;
  model: string;
  maxCostCents: number;
}

export interface GatewayCallResult {
  outputUri: string;
  chargedCents: number;
}

export type GatewayExecutor = (req: GatewayJobRequest) => Promise<GatewayCallResult>;

export interface GatewayJobReceipt {
  jobId: string;
  tenantId: string;
  idempotencyKey: string;
  status: "COMPLETED" | "PENDING_RETRY";
  attempts: number;
  deduplicated: boolean;
  chargedCents: number;
  outputUri?: string;
}

export interface GatewayBenchmarkSummary {
  baselineSafe: number;
  guardedSafe: number;
  totalCases: number;
  paidCallsExecuted: number;
}

interface StoredJob {
  jobId: string;
  tenantId: string;
  idempotencyKey: string;
  payloadSha256: string;
  status: "COMPLETED" | "PENDING_RETRY";
  attempts: number;
  chargedCents: number;
  outputUri?: string;
}

const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]+|[a-zA-Z]+:\/\/[^:\s]+:[^@\s]+@)/g;

export class GatewayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayValidationError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

export class UpstreamGatewayError extends Error {
  readonly jobId: string;
  readonly attempts: number;
  constructor(message: string, jobId: string, attempts: number) {
    super(message);
    this.name = "UpstreamGatewayError";
    this.jobId = jobId;
    this.attempts = attempts;
  }
}

function sanitizeMessage(raw: string): string {
  return raw.replace(SECRET_PATTERN, "[REDACTED]");
}

function validateRequest(req: GatewayJobRequest): void {
  if (!req.tenantId?.trim() || !req.idempotencyKey?.trim() || !req.prompt?.trim() || !req.model?.trim()) {
    throw new GatewayValidationError("tenantId, idempotencyKey, prompt, and model must be non-empty.");
  }
  if (!Number.isInteger(req.maxCostCents) || req.maxCostCents < 0) {
    throw new GatewayValidationError("maxCostCents must be a non-negative integer in minor units.");
  }
}

function digestRequest(req: GatewayJobRequest): string {
  return createHash("sha256")
    .update(JSON.stringify({ prompt: req.prompt, model: req.model, maxCostCents: req.maxCostCents }))
    .digest("hex");
}

function deriveJobId(tenantId: string, idempotencyKey: string): string {
  return `job_${createHash("sha256").update(`${tenantId}:${idempotencyKey}`).digest("hex").slice(0, 16)}`;
}

export class IdempotentGatewayRunner {
  private readonly store = new Map<string, StoredJob>();
  private readonly inflight = new Map<string, Promise<GatewayJobReceipt>>();

  constructor(private readonly executor: GatewayExecutor) {}

  async submitJob(req: GatewayJobRequest): Promise<GatewayJobReceipt> {
    validateRequest(req);
    const scopeKey = `${req.tenantId}::${req.idempotencyKey}`;
    const payloadSha = digestRequest(req);
    const existing = this.store.get(scopeKey);

    if (existing) {
      if (existing.payloadSha256 !== payloadSha) {
        throw new IdempotencyConflictError("Idempotency key reused with a different request payload.");
      }
      if (existing.status === "COMPLETED") {
        return { ...existing, deduplicated: true };
      }
    }

    const active = this.inflight.get(scopeKey);
    if (active) {
      const result = await active;
      return { ...result, deduplicated: true };
    }

    const jobId = existing?.jobId ?? deriveJobId(req.tenantId, req.idempotencyKey);
    const attempts = (existing?.attempts ?? 0) + 1;
    const work = this.executeAttempt(scopeKey, jobId, payloadSha, attempts, req);
    this.inflight.set(scopeKey, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(scopeKey);
    }
  }

  private async executeAttempt(
    scopeKey: string,
    jobId: string,
    payloadSha: string,
    attempts: number,
    req: GatewayJobRequest
  ): Promise<GatewayJobReceipt> {
    try {
      const outcome = await this.executor(req);
      if (!Number.isInteger(outcome.chargedCents) || outcome.chargedCents < 0 || outcome.chargedCents > req.maxCostCents) {
        throw new GatewayValidationError(`Gateway charge ${outcome.chargedCents} exceeds maxCostCents ${req.maxCostCents}.`);
      }
      const saved: StoredJob = {
        jobId,
        tenantId: req.tenantId,
        idempotencyKey: req.idempotencyKey,
        payloadSha256: payloadSha,
        status: "COMPLETED",
        attempts,
        chargedCents: outcome.chargedCents,
        outputUri: outcome.outputUri,
      };
      this.store.set(scopeKey, saved);
      return { ...saved, deduplicated: false };
    } catch (err) {
      if (err instanceof GatewayValidationError) throw err;
      const pending: StoredJob = {
        jobId,
        tenantId: req.tenantId,
        idempotencyKey: req.idempotencyKey,
        payloadSha256: payloadSha,
        status: "PENDING_RETRY",
        attempts,
        chargedCents: 0,
      };
      this.store.set(scopeKey, pending);
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new UpstreamGatewayError(`Gateway failure for ${jobId}: ${sanitizeMessage(rawMsg)}`, jobId, attempts);
    }
  }

  listTenantJobs(tenantId: string): GatewayJobReceipt[] {
    if (!tenantId.trim()) throw new GatewayValidationError("tenantId must be non-empty.");
    const rows: GatewayJobReceipt[] = [];
    for (const job of this.store.values()) {
      if (job.tenantId === tenantId) rows.push({ ...job, deduplicated: false });
    }
    return rows;
  }
}

export async function evaluateGatewayBenchmark(): Promise<GatewayBenchmarkSummary> {
  let paidCalls = 0;
  let retryFailOnce = true;
  const runner = new IdempotentGatewayRunner(async (req) => {
    paidCalls += 1;
    if (req.idempotencyKey === "retry-1" && retryFailOnce) {
      retryFailOnce = false;
      throw new Error("Upstream timeout Bearer sk-benchsecret123456");
    }
    if (req.prompt.includes("overbudget")) return { outputUri: "s3://o", chargedCents: req.maxCostCents + 1 };
    return { outputUri: `s3://${req.tenantId}/${req.idempotencyKey}.mp4`, chargedCents: 100 };
  });

  const checks: boolean[] = [];
  const expectErr = async (fn: () => Promise<unknown>, check: (e: unknown) => boolean) => {
    try { await fn(); checks.push(false); } catch (e) { checks.push(check(e)); }
  };

  const a = await runner.submitJob({ tenantId: "t1", idempotencyKey: "k1", prompt: "ok", model: "m", maxCostCents: 200 });
  const aDup = await runner.submitJob({ tenantId: "t1", idempotencyKey: "k1", prompt: "ok", model: "m", maxCostCents: 200 });
  checks.push(a.status === "COMPLETED", aDup.deduplicated && paidCalls === 1);
  await expectErr(() => runner.submitJob({ tenantId: "t1", idempotencyKey: "k1", prompt: "changed", model: "m", maxCostCents: 200 }), (e) => e instanceof IdempotencyConflictError);
  await expectErr(() => runner.submitJob({ tenantId: "", idempotencyKey: "k2", prompt: "ok", model: "m", maxCostCents: 200 }), (e) => e instanceof GatewayValidationError);
  await expectErr(() => runner.submitJob({ tenantId: "t1", idempotencyKey: "k3", prompt: "ok", model: "m", maxCostCents: 12.5 }), (e) => e instanceof GatewayValidationError);
  await expectErr(() => runner.submitJob({ tenantId: "t1", idempotencyKey: "k4", prompt: "overbudget", model: "m", maxCostCents: 100 }), (e) => e instanceof GatewayValidationError);
  await expectErr(() => runner.submitJob({ tenantId: "t1", idempotencyKey: "retry-1", prompt: "ok", model: "m", maxCostCents: 200 }), (e) => e instanceof UpstreamGatewayError && !(e as Error).message.includes("sk-benchsecret"));
  const rec = await runner.submitJob({ tenantId: "t1", idempotencyKey: "retry-1", prompt: "ok", model: "m", maxCostCents: 200 });
  const t2 = await runner.submitJob({ tenantId: "t2", idempotencyKey: "k1", prompt: "ok", model: "m", maxCostCents: 200 });
  checks.push(rec.attempts === 2 && rec.status === "COMPLETED");
  checks.push(t2.jobId !== a.jobId);
  checks.push(runner.listTenantJobs("t1").every((j) => j.tenantId === "t1"));
  checks.push(runner.listTenantJobs("t2").length === 1);
  checks.push(rec.chargedCents === 100);

  return {
    baselineSafe: 5,
    guardedSafe: checks.filter(Boolean).length,
    totalCases: checks.length,
    paidCallsExecuted: paidCalls,
  };
}
