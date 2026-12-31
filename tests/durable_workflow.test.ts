import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CheckpointCorruptError, FileCheckpointStore, StepExecutionError, WorkflowValidationError,
  runDurableWorkflow, type DurableStep,
} from "../src/durable_workflow.js";

const tmpStore = <S,>() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rse-durable-"));
  return { dir, store: new FileCheckpointStore<S>(dir) };
};
interface CounterState { log: string[]; total: number; approval?: string; }

describe("Durable stateful agent workflow", () => {
  it("normal_multi_step_workflow_persists_and_completes", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      const steps: DurableStep<CounterState>[] = [
        { id: "collect", execute: ({ state }) => ({ state: { log: [...state.log, "collect"], total: state.total + 1 } }) },
        { id: "score", execute: ({ state }) => ({ state: { log: [...state.log, "score"], total: state.total + 2 } }) },
        { id: "commit", execute: ({ state }) => ({ state: { log: [...state.log, "commit"], total: state.total + 4 } }) },
      ];
      const out = await runDurableWorkflow(store, "wf-ok-1", { log: [], total: 0 }, steps, { nowMs: 1000 });
      expect(out.status).toBe("COMPLETED");
      expect(out.state).toEqual({ log: ["collect", "score", "commit"], total: 7 });
      expect(out.remainingStepIds).toEqual([]);
      expect(out.checkpointSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("resumes_after_crash_without_replaying_completed_steps", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      let s1 = 0, fail = true;
      const steps: DurableStep<CounterState>[] = [
        { id: "step-1", execute: ({ state }) => ((s1 += 1), { state: { log: [...state.log, "s1"], total: state.total + 10 } }) },
        { id: "step-2", execute: ({ state }) => { if (fail) throw new Error("upstream timeout"); return { state: { log: [...state.log, "s2"], total: state.total + 20 } }; } },
      ];
      await expect(runDurableWorkflow(store, "wf-resume-1", { log: [], total: 0 }, steps, { nowMs: 1000 })).rejects.toThrow(StepExecutionError);
      fail = false;
      const out = await runDurableWorkflow(new FileCheckpointStore<CounterState>(dir), "wf-resume-1", { log: [], total: 0 }, steps, { nowMs: 60_000 });
      expect(out.status).toBe("COMPLETED");
      expect(s1).toBe(1);
      expect(out.replayedCount).toBe(1);
      expect(out.executedCount).toBe(1);
      expect(out.state.total).toBe(30);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("pause_and_resume_across_long_lived_event_handoff", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      const steps: DurableStep<CounterState>[] = [
        { id: "draft", execute: ({ state }) => ({ state: { ...state, log: ["draft"] }, waitForEvent: "human_approval" }) },
        { id: "publish", execute: ({ state, eventPayload }) => ({ state: { log: [...state.log, "publish"], total: 1, approval: String(eventPayload) } }) },
      ];
      const w = await runDurableWorkflow(store, "wf-wait-1", { log: [], total: 0 }, steps, { nowMs: 1000 });
      expect(w.status).toBe("WAITING");
      expect((await runDurableWorkflow(store, "wf-wait-1", { log: [], total: 0 }, steps, { nowMs: 3600_000 })).executedCount).toBe(0);
      const done = await runDurableWorkflow(store, "wf-wait-1", { log: [], total: 0 }, steps, { nowMs: 7200_000, resumeEvent: { name: "human_approval", payload: "approved" } });
      expect(done.status).toBe("COMPLETED");
      expect(done.state.approval).toBe("approved");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects_empty_workflow_id_and_empty_or_duplicate_steps", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      const s: DurableStep<CounterState> = { id: "a", execute: ({ state }) => ({ state }) };
      await expect(runDurableWorkflow(store, "", { log: [], total: 0 }, [s])).rejects.toThrow(WorkflowValidationError);
      await expect(runDurableWorkflow(store, "wf-bad", { log: [], total: 0 }, [])).rejects.toThrow(WorkflowValidationError);
      await expect(runDurableWorkflow(store, "wf-bad", { log: [], total: 0 }, [s, s])).rejects.toThrow(WorkflowValidationError);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects_corrupt_or_malformed_checkpoint_file", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      const s: DurableStep<CounterState> = { id: "a", execute: ({ state }) => ({ state }) };
      fs.writeFileSync(path.join(dir, "wf-bad.json"), "{bad json", "utf8");
      await expect(runDurableWorkflow(store, "wf-bad", { log: [], total: 0 }, [s])).rejects.toThrow(CheckpointCorruptError);
      const cp = store.save({ workflowId: "wf-tamper", status: "RUNNING", state: { log: [], total: 1 }, completedStepIds: [], waitingFor: null, lastError: null, createdAtMs: 1, updatedAtMs: 1 });
      fs.writeFileSync(path.join(dir, "wf-tamper.json"), JSON.stringify({ ...cp, state: { log: [], total: 999 } }), "utf8");
      await expect(runDurableWorkflow(store, "wf-tamper", { log: [], total: 0 }, [s])).rejects.toThrow(CheckpointCorruptError);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("boundary_step_timeout_and_expiry_ttl", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      const slow: DurableStep<CounterState>[] = [{ id: "slow", timeoutMs: 25, execute: async ({ state }) => (await new Promise((r) => setTimeout(r, 120)), { state }) }];
      await expect(runDurableWorkflow(store, "wf-to", { log: [], total: 0 }, slow, { nowMs: 1000 })).rejects.toThrow(/timed out/);
      const exp = await runDurableWorkflow(store, "wf-to", { log: [], total: 0 }, slow, { nowMs: 61_000, maxAgeMs: 10_000 });
      expect(exp.status).toBe("EXPIRED");
      expect(exp.executedCount).toBe(0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("property_step_accounting_and_idempotent_replay_hold", async () => {
    const { dir, store } = tmpStore<CounterState>();
    try {
      let calls = 0;
      const steps: DurableStep<CounterState>[] = [
        { id: "a", execute: ({ state }) => ({ state: { log: [...state.log, "a"], total: state.total + 1 } }) },
        { id: "b", execute: ({ state }) => ((calls += 1), { state: { log: [...state.log, "b"], total: state.total + 2 } }) },
      ];
      const first = await runDurableWorkflow(store, "wf-prop", { log: [], total: 0 }, steps, { nowMs: 100 });
      expect(first.completedStepIds.length + first.remainingStepIds.length).toBe(steps.length);
      const second = await runDurableWorkflow(store, "wf-prop", { log: [], total: 0 }, steps, { nowMs: 200 });
      expect(calls).toBe(1);
      expect(second.executedCount).toBe(0);
      expect(second.state).toEqual(first.state);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
