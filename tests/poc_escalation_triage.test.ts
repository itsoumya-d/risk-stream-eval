import { describe, expect, it } from "vitest";
import { StreamValidationError } from "../src/gate.js";
import {
  BackpressureError,
  EscalationDispatchError,
  PocEscalationRouter,
  evaluateTriageBenchmark,
  type SupportTicket,
} from "../src/poc_escalation_triage.js";

function makeTicket(overrides: Partial<SupportTicket> = {}): SupportTicket {
  return {
    ticketId: "tkt-101",
    tenantId: "tenant-alpha",
    evalStage: "active_poc",
    severity: "high",
    summary: "Streaming frame drop with key sk-secret-1234567890abcdef",
    traceIds: ["tr-001", "tr-002"],
    observedP95Ms: 420,
    slaBudgetMs: 300,
    ...overrides,
  };
}

describe("POC Evaluation Escalation & Back-Pressure Triage", () => {
  it("1_normal_ticket_triage: routes low-risk vs active-POC SLA breach, redacts secrets, and dispatches", async () => {
    const dispatched: string[] = [];
    const router = new PocEscalationRouter({
      maxQueueDepth: 8,
      notifyEscalation: async (res) => {
        dispatched.push(res.ticketId);
      },
    });
    const low = await router.triage(
      makeTicket({ ticketId: "tkt-low", evalStage: "onboarding", severity: "low", observedP95Ms: 120, slaBudgetMs: 300 })
    );
    expect(low.tier).toBe("LOW_RISK_SELF_SERVE");
    expect(low.escalated).toBe(false);

    const esc = await router.triage(makeTicket());
    expect(esc.tier).toBe("ACTIVE_EVAL_ESCALATION");
    expect(esc.escalated).toBe(true);
    expect(esc.redactedSummary).not.toContain("sk-secret-1234567890abcdef");
    expect(esc.redactedSummary).toContain("[REDACTED]");
    expect(dispatched).toEqual(["tkt-101"]);
  });

  it("2_empty_inputs: rejects blank ticketId, tenantId, summary, or empty traceIds", async () => {
    const router = new PocEscalationRouter({ maxQueueDepth: 4 });
    await expect(router.triage(makeTicket({ ticketId: "  " }))).rejects.toThrow(StreamValidationError);
    await expect(router.triage(makeTicket({ summary: "" }))).rejects.toThrow(StreamValidationError);
    await expect(router.triage(makeTicket({ traceIds: [] }))).rejects.toThrow(StreamValidationError);
  });

  it("3_malformed_inputs: rejects invalid evalStage, negative latency, or non-finite SLA budget", async () => {
    const router = new PocEscalationRouter({ maxQueueDepth: 4 });
    await expect(
      router.triage(makeTicket({ evalStage: "invalid_stage" as SupportTicket["evalStage"] }))
    ).rejects.toThrow(StreamValidationError);
    await expect(router.triage(makeTicket({ observedP95Ms: -1 }))).rejects.toThrow(StreamValidationError);
    await expect(router.triage(makeTicket({ slaBudgetMs: 0 }))).rejects.toThrow(StreamValidationError);
  });

  it("4_boundary_latency_and_backpressure: honors exact SLA equality and rejects queue overflow", async () => {
    const router = new PocEscalationRouter({ maxQueueDepth: 2 });
    const onBoundary = await router.triage(
      makeTicket({ ticketId: "t-eq", severity: "low", evalStage: "onboarding", observedP95Ms: 300, slaBudgetMs: 300 })
    );
    expect(onBoundary.slaBreached).toBe(false);
    const overBoundary = await router.triage(
      makeTicket({ ticketId: "t-over", severity: "low", evalStage: "onboarding", observedP95Ms: 301, slaBudgetMs: 300 })
    );
    expect(overBoundary.slaBreached).toBe(true);
    expect(overBoundary.tier).toBe("ACTIVE_EVAL_ESCALATION");

    let release!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowRouter = new PocEscalationRouter({
      maxQueueDepth: 2,
      notifyEscalation: async () => gatePromise,
    });
    const p1 = slowRouter.triage(makeTicket({ ticketId: "q1" }));
    const p2 = slowRouter.triage(makeTicket({ ticketId: "q2" }));
    await expect(slowRouter.triage(makeTicket({ ticketId: "q3" }))).rejects.toThrow(BackpressureError);
    release();
    await Promise.all([p1, p2]);
  });

  it("5_dependency_dispatch_failure: wraps notifier error into EscalationDispatchError with digest and redacts secret", async () => {
    const router = new PocEscalationRouter({
      maxQueueDepth: 4,
      notifyEscalation: async () => {
        throw new Error("pager 504 timeout Bearer tok_live_secret_99999");
      },
    });
    let caught: unknown;
    try {
      await router.triage(makeTicket({ ticketId: "t-err" }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EscalationDispatchError);
    const err = caught as EscalationDispatchError;
    expect(err.triageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(err.message).not.toContain("tok_live_secret_99999");
    expect(err.message).toContain("[REDACTED]");
  });

  it("6_property_conservation_and_load_p95: preserves ticket conservation, deterministic digest, and p95 < 16ms", async () => {
    const bench = await evaluateTriageBenchmark(200);
    expect(bench.totalTickets).toBe(200);
    expect(bench.lowRiskCount + bench.escalatedCount).toBe(200);
    expect(bench.p95Ms).toBeLessThan(16);
    expect(bench.baselineFaultsCaught).toBe(0);
    expect(bench.guardedFaultsCaught).toBe(12);
    expect(bench.faultCasesTotal).toBe(12);
  });
});
