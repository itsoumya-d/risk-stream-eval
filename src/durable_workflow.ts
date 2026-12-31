import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type WorkflowStatus = "RUNNING" | "WAITING" | "PAUSED_ON_ERROR" | "COMPLETED" | "EXPIRED";
export interface StepResult<S> { state: S; waitForEvent?: string; }
export interface StepContext<S> { workflowId: string; stepId: string; state: S; attempt: number; eventPayload?: unknown; }
export interface DurableStep<S> { id: string; execute: (ctx: StepContext<S>) => Promise<StepResult<S>> | StepResult<S>; timeoutMs?: number; maxAttempts?: number; }
export interface WorkflowCheckpoint<S> {
  workflowId: string; status: WorkflowStatus; state: S; completedStepIds: string[];
  waitingFor: string | null; lastError: string | null; createdAtMs: number; updatedAtMs: number; sha256: string;
}
export interface DurableWorkflowOptions {
  nowMs?: number; maxAgeMs?: number; resumeEvent?: { name: string; payload?: unknown };
  defaultTimeoutMs?: number; defaultMaxAttempts?: number;
}
export interface DurableWorkflowOutcome<S> {
  workflowId: string; status: WorkflowStatus; state: S; completedStepIds: string[]; failedStepId: string | null;
  remainingStepIds: string[]; replayedCount: number; executedCount: number; waitingFor: string | null; checkpointSha256: string;
}
export class WorkflowValidationError extends Error {}
export class CheckpointCorruptError extends Error {}
export class StepExecutionError extends Error {
  constructor(message: string, readonly workflowId: string, readonly stepId: string, readonly attempt: number, readonly checkpointSha256: string) {
    super(message);
  }
}
export interface CheckpointStore<S> {
  load(workflowId: string): WorkflowCheckpoint<S> | null;
  save(checkpoint: Omit<WorkflowCheckpoint<S>, "sha256">): WorkflowCheckpoint<S>;
}

function digestCheckpoint<S>(cp: Omit<WorkflowCheckpoint<S>, "sha256">): string {
  const body = {
    workflowId: cp.workflowId, status: cp.status, state: cp.state, completedStepIds: cp.completedStepIds,
    waitingFor: cp.waitingFor, lastError: cp.lastError, createdAtMs: cp.createdAtMs, updatedAtMs: cp.updatedAtMs,
  };
  return crypto.createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex");
}

function assertSafeId(workflowId: string): void {
  if (!workflowId || !workflowId.trim() || !/^[a-zA-Z0-9._-]+$/.test(workflowId)) {
    throw new WorkflowValidationError(`Invalid workflowId '${workflowId}'.`);
  }
}

function validateSteps<S>(steps: DurableStep<S>[]): void {
  if (!Array.isArray(steps) || steps.length === 0) throw new WorkflowValidationError("Workflow requires at least one step.");
  const seen = new Set<string>();
  for (const s of steps) {
    if (!s?.id?.trim() || typeof s.execute !== "function") throw new WorkflowValidationError("Step requires non-empty id and execute.");
    if (seen.has(s.id)) throw new WorkflowValidationError(`Duplicate step id '${s.id}'.`);
    seen.add(s.id);
    if (s.timeoutMs !== undefined && (!Number.isFinite(s.timeoutMs) || s.timeoutMs <= 0)) throw new WorkflowValidationError(`Invalid timeoutMs for '${s.id}'.`);
    if (s.maxAttempts !== undefined && (!Number.isInteger(s.maxAttempts) || s.maxAttempts < 1)) throw new WorkflowValidationError(`Invalid maxAttempts for '${s.id}'.`);
  }
}

export class FileCheckpointStore<S> implements CheckpointStore<S> {
  constructor(readonly dir: string) {}
  private filePath(id: string): string { assertSafeId(id); return path.join(this.dir, `${id}.json`); }
  load(workflowId: string): WorkflowCheckpoint<S> | null {
    const fp = this.filePath(workflowId);
    if (!fs.existsSync(fp)) return null;
    let p: WorkflowCheckpoint<S>;
    try { p = JSON.parse(fs.readFileSync(fp, "utf8")) as WorkflowCheckpoint<S>; }
    catch (err) { throw new CheckpointCorruptError(`Malformed checkpoint '${workflowId}': ${(err as Error).message}`); }
    if (!p || !Array.isArray(p.completedStepIds) || typeof p.sha256 !== "string") throw new CheckpointCorruptError(`Invalid checkpoint schema '${workflowId}'.`);
    const exp = digestCheckpoint({ ...p, waitingFor: p.waitingFor ?? null, lastError: p.lastError ?? null });
    if (exp !== p.sha256) throw new CheckpointCorruptError(`Checkpoint SHA-256 mismatch '${workflowId}'.`);
    return p;
  }
  save(cp: Omit<WorkflowCheckpoint<S>, "sha256">): WorkflowCheckpoint<S> {
    const fp = this.filePath(cp.workflowId);
    fs.mkdirSync(this.dir, { recursive: true });
    const full: WorkflowCheckpoint<S> = { ...cp, sha256: digestCheckpoint(cp) };
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(full, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, fp);
    return full;
  }
}

async function withTimeout<T>(fn: () => Promise<T> | T, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`step timed out after ${ms}ms`)), ms); });
  try { return await Promise.race([Promise.resolve().then(fn), timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

/** Runs or resumes a stateful, checkpointed multi-step agent workflow across restarts, retries, or waits. */
export async function runDurableWorkflow<S>(
  store: CheckpointStore<S>, workflowId: string, initialState: S, steps: DurableStep<S>[], opts: DurableWorkflowOptions = {}
): Promise<DurableWorkflowOutcome<S>> {
  assertSafeId(workflowId);
  validateSteps(steps);
  const nowMs = opts.nowMs ?? Date.now();
  const outcome = (cp: WorkflowCheckpoint<S>, replayed: number, executed: number): DurableWorkflowOutcome<S> => {
    const done = new Set(cp.completedStepIds);
    return {
      workflowId, status: cp.status, state: cp.state, completedStepIds: [...cp.completedStepIds], failedStepId: null,
      remainingStepIds: steps.map((s) => s.id).filter((id) => !done.has(id)),
      replayedCount: replayed, executedCount: executed, waitingFor: cp.waitingFor, checkpointSha256: cp.sha256,
    };
  };

  let cp = store.load(workflowId) ?? store.save({
    workflowId, status: "RUNNING", state: initialState, completedStepIds: [], waitingFor: null, lastError: null, createdAtMs: nowMs, updatedAtMs: nowMs,
  });
  if (opts.maxAgeMs !== undefined && cp.status !== "COMPLETED" && nowMs - cp.updatedAtMs > opts.maxAgeMs) {
    cp = store.save({ ...cp, status: "EXPIRED", updatedAtMs: nowMs });
    return outcome(cp, cp.completedStepIds.length, 0);
  }
  const completed = new Set(cp.completedStepIds);
  const replayedCount = completed.size;
  let executedCount = 0;
  let eventPayload: unknown;

  if (cp.status === "WAITING" && cp.waitingFor) {
    if (!opts.resumeEvent || opts.resumeEvent.name !== cp.waitingFor) return outcome(cp, replayedCount, 0);
    eventPayload = opts.resumeEvent.payload;
    cp = store.save({ ...cp, status: "RUNNING", waitingFor: null, updatedAtMs: nowMs });
  }
  for (const step of steps) {
    if (completed.has(step.id)) continue;
    const timeoutMs = step.timeoutMs ?? opts.defaultTimeoutMs ?? 5000;
    const maxAttempts = step.maxAttempts ?? opts.defaultMaxAttempts ?? 1;
    let result: StepResult<S> | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        result = await withTimeout(() => step.execute({ workflowId, stepId: step.id, state: cp.state, attempt, eventPayload }), timeoutMs);
        eventPayload = undefined;
        executedCount += 1;
        break;
      } catch (err) {
        if (attempt === maxAttempts) {
          const msg = err instanceof Error ? err.message : String(err);
          cp = store.save({ ...cp, status: "PAUSED_ON_ERROR", lastError: msg, updatedAtMs: nowMs });
          throw new StepExecutionError(msg, workflowId, step.id, attempt, cp.sha256);
        }
      }
    }
    if (!result) continue;
    completed.add(step.id);
    const nextDone = [...cp.completedStepIds, step.id];
    const wait = result.waitForEvent ?? null;
    cp = store.save({ ...cp, status: wait ? "WAITING" : "RUNNING", state: result.state, completedStepIds: nextDone, waitingFor: wait, lastError: null, updatedAtMs: nowMs });
    if (wait) return outcome(cp, replayedCount, executedCount);
  }
  cp = store.save({ ...cp, status: "COMPLETED", waitingFor: null, lastError: null, updatedAtMs: nowMs });
  return outcome(cp, replayedCount, executedCount);
}
