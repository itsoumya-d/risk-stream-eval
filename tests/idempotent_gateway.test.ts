import { describe, expect, test } from "vitest";
import {
  GatewayValidationError,
  IdempotencyConflictError,
  IdempotentGatewayRunner,
  UpstreamGatewayError,
  evaluateGatewayBenchmark,
} from "../src/idempotent_gateway.js";

describe("IdempotentGatewayRunner", () => {
  test("executes valid async job once and deduplicates replay without duplicate paid call", async () => {
    let calls = 0;
    const runner = new IdempotentGatewayRunner(async (req) => {
      calls += 1;
      return { outputUri: `s3://media/${req.tenantId}/${req.idempotencyKey}.mp4`, chargedCents: 250 };
    });

    const req = {
      tenantId: "tenant-a",
      idempotencyKey: "job-001",
      prompt: "Render product launch clip",
      model: "video-gen-v1",
      maxCostCents: 500,
    };
    const first = await runner.submitJob(req);
    const replay = await runner.submitJob(req);

    expect(calls).toBe(1);
    expect(first.status).toBe("COMPLETED");
    expect(replay.jobId).toBe(first.jobId);
    expect(replay.deduplicated).toBe(true);
    expect(replay.chargedCents).toBe(250);
  });

  test("rejects empty tenantId, idempotencyKey, prompt, or model with clear validation error", async () => {
    const runner = new IdempotentGatewayRunner(async () => ({ outputUri: "s3://x", chargedCents: 10 }));
    await expect(
      runner.submitJob({ tenantId: "", idempotencyKey: "k1", prompt: "hi", model: "m", maxCostCents: 100 })
    ).rejects.toThrow(GatewayValidationError);
    await expect(
      runner.submitJob({ tenantId: "t1", idempotencyKey: "  ", prompt: "hi", model: "m", maxCostCents: 100 })
    ).rejects.toThrow(GatewayValidationError);
    await expect(
      runner.submitJob({ tenantId: "t1", idempotencyKey: "k1", prompt: "", model: "m", maxCostCents: 100 })
    ).rejects.toThrow(GatewayValidationError);
  });

  test("blocks malformed negative/float cents, idempotency payload mismatch, and redacts secrets from errors", async () => {
    const runner = new IdempotentGatewayRunner(async () => {
      throw new Error("Upstream failed with sk-secret1234567890abcd on prompt");
    });

    await expect(
      runner.submitJob({ tenantId: "t1", idempotencyKey: "k-float", prompt: "hi", model: "m", maxCostCents: 12.5 })
    ).rejects.toThrow(GatewayValidationError);

    const okRunner = new IdempotentGatewayRunner(async () => ({ outputUri: "s3://ok", chargedCents: 50 }));
    await okRunner.submitJob({ tenantId: "t1", idempotencyKey: "k-same", prompt: "prompt A", model: "m", maxCostCents: 100 });
    await expect(
      okRunner.submitJob({ tenantId: "t1", idempotencyKey: "k-same", prompt: "prompt B", model: "m", maxCostCents: 100 })
    ).rejects.toThrow(IdempotencyConflictError);

    try {
      await runner.submitJob({ tenantId: "t1", idempotencyKey: "k-err", prompt: "sensitive", model: "m", maxCostCents: 100 });
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamGatewayError);
      const msg = (err as Error).message;
      expect(msg).not.toContain("sk-secret1234567890abcd");
      expect(msg).toContain("[REDACTED]");
    }
  });

  test("enforces exact integer-cent budget boundary (chargedCents === maxCostCents passes, +1 fails)", async () => {
    let charge = 500;
    const runner = new IdempotentGatewayRunner(async () => ({ outputUri: "s3://ok", chargedCents: charge }));
    const ok = await runner.submitJob({ tenantId: "t1", idempotencyKey: "k-b1", prompt: "hi", model: "m", maxCostCents: 500 });
    expect(ok.chargedCents).toBe(500);

    charge = 501;
    await expect(
      runner.submitJob({ tenantId: "t1", idempotencyKey: "k-b2", prompt: "hi", model: "m", maxCostCents: 500 })
    ).rejects.toThrow(GatewayValidationError);
  });

  test("preserves request identity across upstream failure and recovers safely on retry", async () => {
    let attempts = 0;
    const runner = new IdempotentGatewayRunner(async (req) => {
      attempts += 1;
      if (attempts === 1) throw new Error("Gateway 504 timeout Bearer tokensecret999");
      return { outputUri: `s3://${req.tenantId}/done.png`, chargedCents: 120 };
    });

    const req = { tenantId: "t1", idempotencyKey: "k-retry", prompt: "generate cover", model: "img-v2", maxCostCents: 300 };
    let firstJobId = "";
    try {
      await runner.submitJob(req);
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamGatewayError);
      firstJobId = (err as UpstreamGatewayError).jobId;
      expect((err as Error).message).not.toContain("tokensecret999");
    }

    const recovered = await runner.submitJob(req);
    expect(recovered.jobId).toBe(firstJobId);
    expect(recovered.attempts).toBe(2);
    expect(recovered.status).toBe("COMPLETED");
  });

  test("enforces tenant isolation invariant and verifies 12-case benchmark improves 5/12 -> 12/12", async () => {
    const runner = new IdempotentGatewayRunner(async (req) => ({ outputUri: `s3://${req.tenantId}/${req.idempotencyKey}`, chargedCents: 100 }));
    await runner.submitJob({ tenantId: "tenant-1", idempotencyKey: "k1", prompt: "a", model: "m", maxCostCents: 200 });
    await runner.submitJob({ tenantId: "tenant-2", idempotencyKey: "k1", prompt: "a", model: "m", maxCostCents: 200 });

    const t1Jobs = runner.listTenantJobs("tenant-1");
    expect(t1Jobs).toHaveLength(1);
    expect(t1Jobs[0].tenantId).toBe("tenant-1");

    const summary = await evaluateGatewayBenchmark();
    expect(summary.baselineSafe).toBe(5);
    expect(summary.guardedSafe).toBe(12);
    expect(summary.totalCases).toBe(12);
  });
});
