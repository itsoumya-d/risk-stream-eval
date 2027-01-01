# risk-stream-eval

[![ci](https://github.com/itsoumya-d/risk-stream-eval/actions/workflows/ci.yml/badge.svg)](https://github.com/itsoumya-d/risk-stream-eval/actions/workflows/ci.yml)
[![native](https://github.com/itsoumya-d/risk-stream-eval/actions/workflows/native.yml/badge.svg)](https://github.com/itsoumya-d/risk-stream-eval/actions/workflows/native.yml)
[![Node 22+](https://img.shields.io/badge/node-22%2B-339933.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Deterministic stream materialization, country compliance packs, cost caps, and citation-verified human checkpoints for multi-jurisdiction risk intelligence pipelines (TypeScript + pure-stdlib Rust native core `verify_webhook_signature`).

> **Not legal or tax advice - check the official source.** Rules as of `2026-12-11`.

## Why this exists

External signal pipelines fail at two seams simultaneously: lazy async stream consumers silently drop trailing items before downstream indexing completes, and unguarded LLM risk classifiers either cite unverified domains, overrun token cost caps, or auto-publish critical compliance signals without human approval. `risk-stream-eval` materializes streams completely, validates citations against trusted hosts, enforces `maxCostUsd`, evaluates explicit jurisdiction rule packs (`packs/<country>/rules.json`), and emits an order-invariant SHA-256 rollback/checkpoint digest.

## Measured Before vs After (Benchmarks & Test Suite)

Run with one command (zero external accounts or API keys required):

```bash
npm ci && npm test && npm run eval   # 8/8 suites, 49/49 Vitest tests
cd rust && cargo test --all          # Rust native core: 6 unit + parity
```

- **Streaming gate (`12` cases):** `2 / 12` (`0.1667`) unguarded baseline → **`12 / 12` (`1.0000`)** guarded (`evaluateRiskStreamBatch`).
- **Gateway / Triage / Lifecycle benchmarks:** gateway **`5 / 12` → `12 / 12`**, triage faults **`0 / 12` → `12 / 12`** (`p95 0.037 ms`), lifecycle **`4 / 12` → `12 / 12`**, channel handoffs **`200 / 200`** (`p95 0.872 ms`).
- **Test & CI status:** **`8 / 8` Vitest files (`49 / 49` tests)** passing (`main` `ci` run `52900193172` green) + Rust `verify_webhook_signature` (`6 / 6` unit + parity, `native` run `52738844951` green).

## Jurisdiction Coverage (`rules as of 2026-12-11`)

| Country | Pack Path | Rules Verified | Primary Official Sources |
|---|---|---:|---|
| `gb` (United Kingdom) | `packs/gb/rules.json` | 3 | [FCA](https://www.fca.org.uk/consumers/misleading-financial-promotions), [ICO](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/personal-information-what-is-it/), [GOV.UK](https://www.gov.uk/guidance/uk-sanctions) |
| `us` (United States) | `packs/us/rules.json` | 2 | [OFAC](https://sanctionslist.ofac.treas.gov/), [DOJ FCPA](https://www.justice.gov/criminal/criminal-fraud/foreign-corrupt-practices-act) |

All rule URLs and verification dates are locked in [`sources.lock.json`](sources.lock.json).

## Channel Integration Adapter (`evaluateChannelHandoff`)

Partner CX, CCaaS, Voice AI, and Chat AI integrations connect external session streams to `risk-stream-eval` through `evaluateChannelHandoff`:

1. Verifies `<timestamp>.<rawBody>` HMAC-SHA256 webhook signatures in constant time (`node:crypto`) and enforces bounded clock skew (`maxClockSkewSeconds = 300`).
2. Validates SSO assertions (`sub`, matching `tenant`, unexpired `expSeconds`) before normalizing partner `events`.
3. Delegates events through `evaluateRiskStreamBatch` for host citation verification, PII redaction, token budget caps, and SHA-256 checkpointing; surfaces downstream transport errors as `ChannelDispatchError` retaining `checkpointSha256`.

```bash
npm run eval
# channelBenchmark: 200 / 200 passed, p95 = 0.158 ms (0 channel checks before -> 200 / 200 after)
```

Limits: signature verification covers shared-secret HMAC-SHA256 and in-memory SSO claims; OIDC JWKS key rotation and live partner webhook retries remain caller-supplied via `dispatch`.

## Idempotent Gateway & Tenant Job Runner (`IdempotentGatewayRunner`)

`IdempotentGatewayRunner` (`src/idempotent_gateway.ts`) wraps typed async model/media gateway calls with tenant-scoped idempotency keys (`(tenantId, idempotencyKey)`), SHA-256 payload conflict detection (`IdempotencyConflictError`), exact integer-cent budget caps (`maxCostCents`), request identity preservation across upstream failures (`PENDING_RETRY` -> safe retry recovery), and automatic `[REDACTED]` secret stripping in `UpstreamGatewayError` messages.

```bash
npm run eval
# gatewayBenchmark: 5 / 12 naive before -> 12 / 12 safe after (deduplicated replays, tenant isolation, zero secret leaks)
```

Limits: stores job receipts in an in-memory `Map` and calls injected `GatewayExecutor` callbacks rather than persisting to PostgreSQL RLS tables or `pg-boss` queues directly.

## Dependencies

Zero runtime npm dependencies (uses Node.js >= 22 built-ins `node:crypto` and `node:fs`); dev-only `typescript`, `@types/node`, and `vitest` for strict typechecking and test execution.

## Not Covered Yet

- Additional jurisdiction packs (`eu`, `de`, `nl`, `sg`) beyond `gb` and `us`.
- Live AWS SQS consumer acknowledgment callbacks and persistent Postgres checkpoint storage (supplied in-memory via `evaluateRiskStreamBatch`).

## Verify-and-Repair Loop (`rubric.json` + JSONL Ledger)

`src/verify_repair.ts` scores any `StreamBatchReport` from `0` to `100` using `rubric.json`, mechanically repairs safe faults in at most `3` rounds (recording one JSONL line per round), and reports non-mechanical faults (such as missing `https://` citations on `AUTO_PUBLISHED` signals) for human review without guessing.

| Check ID | Weight | Kind | Rule |
| --- | ---: | --- | --- |
| `country_format` | 15 | mechanical | Lowercase 2-letter ISO code |
| `confidence_range` | 20 | mechanical | Finite confidence in `[0, 1]` |
| `summary_consistency` | 25 | mechanical | Counts, cost, and budget match entries |
| `checkpoint_digest` | 15 | mechanical | SHA-256 matches canonical report |
| `citation_grounded` | 25 | human | `AUTO_PUBLISHED` entries carry `https://` `sourceUrl` |

Before -> after example (`npx vitest run tests/verify_repair.test.ts`):
- Mechanical-fault fixture (`country: " US "`, `confidence: 1.45`, stale totals/digest): **`25/100` before -> `100/100` after 1 round** (1 JSONL ledger entry written).
- Non-mechanical fixture (missing `sourceUrl` on `AUTO_PUBLISHED`): stays **`75/100`**, `sourceUrl` untouched, escalated in `humanIssues`.

## Evaluation Support & Escalation Triage (`PocEscalationRouter`)

After this, solutions engineers can triage inbound evaluation support tickets with secret redaction, SLA latency gating, tier routing, and bounded-queue backpressure with one command (`npm run eval`).

`PocEscalationRouter` (`src/poc_escalation_triage.ts`) classifies incoming tickets (`LOW_RISK_SELF_SERVE`, `ACTIVE_EVAL_ESCALATION`, `PRODUCTION_OUTAGE`), strips `Bearer` / `sk-` secrets, enforces `maxQueueDepth` backpressure (`BackpressureError`), and wraps downstream notification timeouts in `EscalationDispatchError` with a deterministic SHA-256 `triageDigest`.

```bash
npm run eval
```

Measured locally under 200-ticket load: **`0 / 12` baseline faults caught -> `12 / 12` guarded faults caught**, **`200 / 200`** valid tickets routed (`40` low-risk, `160` escalated), **`p95 = 0.007 ms`** (within the `16 ms` SLA budget); `npx vitest run tests/poc_escalation_triage.test.ts` -> `6 / 6` specs green.

Limits: tracks queue backpressure in memory for single-process Node workers and expects callers to inject Slack/PagerDuty transport callbacks via `notifyEscalation`.

## Sales Lifecycle Agent Workflow Gate (`runLifecycleWorkflow`)

`src/lifecycle_workflow.ts` orchestrates typed multi-step sales lifecycle workflows (`LEAD_QUALIFICATION`, `MEETING_PREP`, `LIVE_ASSIST`, `ROLEPLAY_PRACTICE`, `OUTBOUND_DRAFT`, `FOLLOW_UP`) with integer-cent budget caps (`maxCostCents`), opt-in consent gating for external stages (`BLOCKED_NO_CONSENT`), trusted-HTTPS citation checks (`BLOCKED_UNGROUNDED`), secret/email redaction, timeout-wrapped step execution (`LifecycleStepError` preserving `checkpointSha256`), and exact step accounting (`stepsIn === stepsCompleted + stepsHeld + stepsBlocked`).

```bash
npm run eval
# lifecycleBenchmark: cases = 12, naiveSafe = 4 -> guardedSafe = 12 (passed: true)
```

Limits: runs in-memory with caller-supplied `LifecycleStepExecutor` callbacks; does not send live outbound email/SMS or persist workflow checkpoints to a database.

## Native core (Rust)

`rust/verify_webhook_signature` is the Rust version of `verifyWebhookSignature` in `src/channel_adapter.ts`. It validates `<timestamp>.<rawBody>` HMAC-SHA256 webhook signatures in constant time and enforces a bounded clock-skew window using only the Rust standard library.

Why native: It runs without a Node runtime, enforces `#![forbid(unsafe_code)]`, and turns extreme timestamp differences into a typed error via checked `i64` arithmetic.

Run its tests: `cd rust && cargo test --all`

Parity: the Rust code and the original give the same answer on all 14 cases of `fixtures/verify_webhook_signature.json`, which `scripts/native_fixtures.mjs` writes by running the original.

## Use it from an agent

Install the `risk-stream-eval` skill for Claude Code, Codex, or Cursor:

```bash
git clone https://github.com/itsoumya-d/risk-stream-eval.git && cd risk-stream-eval
npm ci && npm run build
cp -r skills/risk-stream-eval ~/.claude/skills/risk-stream-eval
```

First prompt to give your agent: `Run the risk-stream-eval skill on skills/risk-stream-eval/fixtures/sample_report.json, stopping before writing any files.`

Measured locally (`npx vitest run tests/agent_skill.test.ts`): `0 / 6` runnable skill steps before -> `6 / 6` after (`25/100` -> `100/100` mechanical repair gated behind `--approve`; non-mechanical missing citations remain `75/100` and escalate in `humanIssues`).

## Stateful Durable Agent Workflow (`runDurableWorkflow`)

`src/durable_workflow.ts` runs and resumes multi-step agent workflows across process restarts, retries, timeouts, and long-lived external events without replaying completed steps.

- **Atomic verified checkpoints (`FileCheckpointStore`):** temp-file write + rename with SHA-256 digest verification (`CheckpointCorruptError` on malformed JSON or tampering).
- **Pause/resume & TTL:** steps can pause with `waitForEvent` (`WAITING`) and resume when a matching `resumeEvent` arrives; stale sessions past `maxAgeMs` transition to `EXPIRED`.
- **Bounded retries & step accounting:** `timeoutMs` and `maxAttempts` raise `StepExecutionError` retaining `checkpointSha256`; `completedStepIds.length + remainingStepIds.length === steps.length`.

```bash
npx vitest run tests/durable_workflow.test.ts
# 0 / 7 durable workflow checks before -> 7 / 7 after (crash resume, event handoff, corruption check, timeout/TTL, idempotent replay)
```

Limits: persists checkpoints as local JSON files via `FileCheckpointStore`; multi-worker distributed locking and SQL storage backends require a caller-supplied `CheckpointStore` implementation.
