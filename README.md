# risk-stream-eval

Deterministic stream materialization, country compliance packs, cost caps, and citation-verified human checkpoints for multi-jurisdiction risk intelligence pipelines.

> **Not legal or tax advice - check the official source.** Rules as of `2026-12-11`.

## Why this exists

External signal pipelines fail at two seams simultaneously: lazy async stream consumers silently drop trailing items before downstream indexing completes, and unguarded LLM risk classifiers either cite unverified domains, overrun token cost caps, or auto-publish critical compliance signals without human approval. `risk-stream-eval` materializes streams completely, validates citations against trusted hosts, enforces `maxCostUsd`, evaluates explicit jurisdiction rule packs (`packs/<country>/rules.json`), and emits an order-invariant SHA-256 rollback/checkpoint digest.

## Measured Before vs After (12-Case Benchmark)

Run with one command (zero external accounts or API keys required):

```bash
npm install && npm test && npm run eval
```

- **Unguarded streaming baseline (`evaluateUnguardedBaseline`):** `2 / 12` safe (`0.1667` pass rate — silent lazy-stream truncation, unredacted personal identifiers, ungrounded URLs, and budget overruns slip through).
- **Guarded evaluation gate (`evaluateRiskStreamBatch`):** `12 / 12` (`1.0000` pass rate across all 12 benchmark cases; `6 / 6` Vitest specs green).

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
