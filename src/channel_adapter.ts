import { createHmac, timingSafeEqual } from "node:crypto";
import {
  StreamValidationError,
  evaluateRiskStreamBatch,
  type RawSignalRecord,
  type StreamBatchReport,
} from "./gate.js";

export type PartnerChannel = "voice_ai" | "chat_ai" | "ccaas";

export interface SsoClaim {
  sub: string;
  tenant: string;
  expSeconds: number;
}

export interface ChannelEventPayload {
  eventId: string;
  text: string;
  sourceUrl: string;
  confidence: number;
  costUsd: number;
}

export interface ChannelHandoffRequest {
  channel: PartnerChannel;
  batchId: string;
  tenantId: string;
  country: string;
  rawBody: string;
  signatureHex: string;
  timestampSeconds: number;
  nowSeconds?: number;
  webhookSecret: string;
  maxClockSkewSeconds?: number;
  ssoClaim: SsoClaim;
  maxCostUsd: number;
  minAutoPublishConfidence?: number;
  trustedHosts?: string[];
  packsDir?: string;
  dispatch?: (report: StreamBatchReport) => Promise<void>;
}

export interface ChannelHandoffResult {
  channel: PartnerChannel;
  tenantId: string;
  sessionId: string;
  ssoSubject: string;
  batchReport: StreamBatchReport;
}

export interface ChannelBenchmarkSummary {
  totalHandoffs: number;
  passed: number;
  p95Ms: number;
}

export class ChannelAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAuthError";
  }
}

export class ChannelDispatchError extends Error {
  readonly checkpointSha256: string;
  constructor(message: string, checkpointSha256: string) {
    super(message);
    this.name = "ChannelDispatchError";
    this.checkpointSha256 = checkpointSha256;
  }
}

/** Signs `<timestamp>.<rawBody>` using HMAC-SHA256 hex for partner webhook dispatch/tests. */
export function signChannelWebhook(rawBody: string, timestampSeconds: number, secret: string): string {
  return createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`).digest("hex");
}

/** Validates HMAC-SHA256 webhook signature in constant time and enforces bounded clock skew. */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHex: string,
  timestampSeconds: number,
  nowSeconds: number,
  secret: string,
  maxSkewSeconds = 300
): void {
  if (!rawBody.trim()) {
    throw new StreamValidationError("Webhook rawBody cannot be empty");
  }
  if (!secret || !signatureHex || !/^[a-f0-9]{64}$/i.test(signatureHex)) {
    throw new ChannelAuthError("Missing or malformed SHA-256 webhook signature");
  }
  if (!Number.isFinite(timestampSeconds) || !Number.isFinite(nowSeconds) || maxSkewSeconds < 0) {
    throw new ChannelAuthError("Invalid timestamp or clock skew configuration");
  }
  if (Math.abs(nowSeconds - timestampSeconds) > maxSkewSeconds) {
    throw new ChannelAuthError(`Webhook timestamp outside ${maxSkewSeconds}s clock skew window`);
  }
  const expectedHex = signChannelWebhook(rawBody, timestampSeconds, secret);
  const actualBuf = Buffer.from(signatureHex.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ChannelAuthError("Webhook HMAC-SHA256 signature mismatch");
  }
}

/** Validates SSO tenant assertion claims and expiry prior to routing partner events. */
export function validateSsoClaim(claim: SsoClaim, expectedTenantId: string, nowSeconds: number): void {
  if (!claim || typeof claim.sub !== "string" || !claim.sub.trim()) {
    throw new ChannelAuthError("SSO claim subject (sub) is required");
  }
  if (claim.tenant !== expectedTenantId) {
    throw new ChannelAuthError(`SSO tenant mismatch: expected '${expectedTenantId}', got '${claim.tenant}'`);
  }
  if (!Number.isFinite(claim.expSeconds) || claim.expSeconds <= nowSeconds) {
    throw new ChannelAuthError("SSO assertion has expired");
  }
}

/** Verifies partner channel auth + SSO, normalizes session events, and gates via evaluateRiskStreamBatch. */
export async function evaluateChannelHandoff(req: ChannelHandoffRequest): Promise<ChannelHandoffResult> {
  const nowSeconds = req.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = req.maxClockSkewSeconds ?? 300;
  verifyWebhookSignature(req.rawBody, req.signatureHex, req.timestampSeconds, nowSeconds, req.webhookSecret, maxSkew);
  validateSsoClaim(req.ssoClaim, req.tenantId, nowSeconds);

  let parsed: { sessionId?: unknown; events?: unknown };
  try {
    parsed = JSON.parse(req.rawBody) as { sessionId?: unknown; events?: unknown };
  } catch {
    throw new StreamValidationError("Malformed JSON webhook body");
  }
  if (typeof parsed.sessionId !== "string" || !parsed.sessionId.trim()) {
    throw new StreamValidationError("Webhook payload sessionId must be a non-empty string");
  }
  if (!Array.isArray(parsed.events) || parsed.events.length === 0) {
    throw new StreamValidationError("Webhook payload events cannot be empty");
  }

  const records: RawSignalRecord[] = parsed.events.map((e, idx) => {
    const item = e as Partial<ChannelEventPayload>;
    if (!item || typeof item.eventId !== "string" || typeof item.text !== "string") {
      throw new StreamValidationError(`Malformed channel event at index ${idx}`);
    }
    return {
      signalId: item.eventId,
      text: item.text,
      sourceUrl: String(item.sourceUrl ?? ""),
      confidence: Number(item.confidence ?? 0),
      costUsd: Number(item.costUsd ?? 0),
    };
  });

  const batchReport = await evaluateRiskStreamBatch({
    batchId: req.batchId,
    country: req.country,
    maxCostUsd: req.maxCostUsd,
    minAutoPublishConfidence: req.minAutoPublishConfidence,
    trustedHosts: req.trustedHosts,
    packsDir: req.packsDir,
    items: records,
  });

  if (req.dispatch) {
    try {
      await req.dispatch(batchReport);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ChannelDispatchError(
        `Channel '${req.channel}' dispatch failed for batch '${req.batchId}': ${msg}`,
        batchReport.checkpointSha256
      );
    }
  }

  return {
    channel: req.channel,
    tenantId: req.tenantId,
    sessionId: parsed.sessionId,
    ssoSubject: req.ssoClaim.sub,
    batchReport,
  };
}

/** Deterministic latency benchmark (ms p95) over signed Voice/Chat AI handoffs. */
export async function evaluateChannelBenchmark(count = 200): Promise<ChannelBenchmarkSummary> {
  const secret = "bench-secret";
  const now = 1_765_000_000;
  const latencies: number[] = [];
  let passed = 0;

  for (let i = 0; i < count; i++) {
    const channel: PartnerChannel = i % 3 === 0 ? "voice_ai" : i % 3 === 1 ? "chat_ai" : "ccaas";
    const rawBody = JSON.stringify({
      sessionId: `bench-sess-${i}`,
      events: [
        {
          eventId: `evt-${i}`,
          text: `Session ${i} verified user@example.co.uk inquiry`,
          sourceUrl: "https://www.bbc.co.uk/news/uk-1",
          confidence: 0.9,
          costUsd: 0.01,
        },
      ],
    });
    const ts = now - 5;
    const t0 = performance.now();
    const res = await evaluateChannelHandoff({
      channel,
      batchId: `bench-${i}`,
      tenantId: "tenant-bench",
      country: "gb",
      rawBody,
      signatureHex: signChannelWebhook(rawBody, ts, secret),
      timestampSeconds: ts,
      nowSeconds: now,
      webhookSecret: secret,
      ssoClaim: { sub: `svc-${i}`, tenant: "tenant-bench", expSeconds: now + 300 },
      maxCostUsd: 0.5,
      trustedHosts: ["bbc.co.uk"],
    });
    const elapsed = performance.now() - t0;
    latencies.push(elapsed);
    if (res.batchReport.entries[0].redacted && res.batchReport.checkpointSha256.length === 64) {
      passed++;
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1));
  return {
    totalHandoffs: count,
    passed,
    p95Ms: Number((sorted[idx] ?? 0).toFixed(3)),
  };
}
