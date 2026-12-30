import { describe, expect, it } from "vitest";
import {
  LifecycleStepError,
  LifecycleValidationError,
  evaluateLifecycleBenchmark,
  runLifecycleWorkflow,
  type LifecycleWorkflowRequest,
} from "../src/lifecycle_workflow.js";

const baseRequest = (overrides: Partial<LifecycleWorkflowRequest> = {}): LifecycleWorkflowRequest => ({
  workflowId: "wf-deal-101",
  tenantId: "tenant-acme",
  contactConsent: true,
  maxCostCents: 100,
  trustedHosts: ["crm.example.com"],
  sources: [{ id: "crm-1", url: "https://crm.example.com/accounts/101", snippet: "Expansion Q3" }],
  steps: [
    { stepId: "s1", stage: "LEAD_QUALIFICATION", promptSummary: "Qualify deal", estimatedCostCents: 15, sourceIds: ["crm-1"] },
    { stepId: "s2", stage: "MEETING_PREP", promptSummary: "Build call brief", estimatedCostCents: 20, sourceIds: ["crm-1"] },
    { stepId: "s3", stage: "OUTBOUND_DRAFT", promptSummary: "Draft recap email", estimatedCostCents: 15, sourceIds: ["crm-1"] },
  ],
  ...overrides,
});

describe("runLifecycleWorkflow", () => {
  it("completes grounded internal steps and holds external drafts for review", async () => {
    const report = await runLifecycleWorkflow(baseRequest());
    expect(report.stepsIn).toBe(3);
    expect(report.stepsCompleted).toBe(2);
    expect(report.stepsHeld).toBe(1);
    expect(report.stepsBlocked).toBe(0);
    expect(report.totalCostCents).toBe(50);
    expect(report.budgetRemainingCents).toBe(50);
    expect(report.results[2].outcome).toBe("REQUIRES_HUMAN_APPROVAL");
    expect(report.checkpointSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects empty steps with LifecycleValidationError", async () => {
    await expect(runLifecycleWorkflow(baseRequest({ steps: [] }))).rejects.toThrow(LifecycleValidationError);
  });

  it("rejects malformed tenant/budget inputs", async () => {
    await expect(runLifecycleWorkflow(baseRequest({ tenantId: "   " }))).rejects.toThrow(LifecycleValidationError);
    await expect(runLifecycleWorkflow(baseRequest({ maxCostCents: 12.5 }))).rejects.toThrow(LifecycleValidationError);
  });

  it("enforces exact integer-cent budget boundary", async () => {
    const exact = await runLifecycleWorkflow(baseRequest({ maxCostCents: 50 }));
    expect(exact.stepsBlocked).toBe(0);
    expect(exact.budgetRemainingCents).toBe(0);

    const short = await runLifecycleWorkflow(baseRequest({ maxCostCents: 49 }));
    expect(short.results[2].outcome).toBe("BLOCKED_BUDGET");
    expect(short.totalCostCents).toBe(35);
  });

  it("blocks unconsented outreach and untrusted citations, and redacts secrets", async () => {
    const req = baseRequest({
      contactConsent: false,
      sources: [{ id: "bad", url: "http://evil.invalid/x", snippet: "bad" }],
      steps: [
        { stepId: "s1", stage: "OUTBOUND_DRAFT", promptSummary: "Cold note", estimatedCostCents: 10 },
        { stepId: "s2", stage: "MEETING_PREP", promptSummary: "Use bad source", estimatedCostCents: 10, sourceIds: ["bad"] },
        { stepId: "s3", stage: "LIVE_ASSIST", promptSummary: "Cue", estimatedCostCents: 10 },
      ],
    });
    const report = await runLifecycleWorkflow(req, async () => "Token Bearer abc.def.ghi contact ceo@example.org");
    expect(report.results[0].outcome).toBe("BLOCKED_NO_CONSENT");
    expect(report.results[1].outcome).toBe("BLOCKED_UNGROUNDED");
    expect(report.results[2].redacted).toBe(true);
    expect(report.results[2].outputText).not.toContain("abc.def.ghi");
    expect(report.results[2].outputText).not.toContain("ceo@example.org");
  });

  it("wraps executor timeout and failure in LifecycleStepError with checkpoint", async () => {
    await expect(
      runLifecycleWorkflow(
        baseRequest({ stepTimeoutMs: 15 }),
        async (step) => {
          if (step.stepId === "s2") {
            await new Promise((r) => setTimeout(r, 80));
          }
          return "ok";
        },
      ),
    ).rejects.toMatchObject({ name: LifecycleStepError.name, stepId: "s2", checkpointSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("conserves step counts and passes all 12 benchmark cases", async () => {
    const report = await runLifecycleWorkflow(baseRequest());
    expect(report.stepsIn).toBe(report.stepsCompleted + report.stepsHeld + report.stepsBlocked);
    const repeat = await runLifecycleWorkflow(baseRequest());
    expect(repeat.checkpointSha256).toBe(report.checkpointSha256);

    const bench = await evaluateLifecycleBenchmark();
    expect(bench.cases).toBe(12);
    expect(bench.naiveSafe).toBe(4);
    expect(bench.guardedSafe).toBe(12);
    expect(bench.passed).toBe(true);
  });
});
