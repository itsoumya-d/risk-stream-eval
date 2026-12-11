import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { StreamValidationError } from "../src/gate.js";
import {
  ChannelAuthError,
  ChannelDispatchError,
  evaluateChannelBenchmark,
  evaluateChannelHandoff,
  signChannelWebhook,
  type ChannelHandoffRequest,
} from "../src/channel_adapter.js";

const SECRET = "test-channel-webhook-secret";
const NOW = 1_765_000_000;

function makeSignedRequest(overrides: Partial<ChannelHandoffRequest> = {}): ChannelHandoffRequest {
  const payload = {
    sessionId: "sess-101",
    events: [
      {
        eventId: "evt-1",
        text: "Caller shared contact john.smith@example.co.uk regarding FX account.",
        sourceUrl: "https://www.bbc.co.uk/news/uk-1",
        confidence: 0.92,
        costUsd: 0.02,
      },
    ],
  };
  const rawBody = overrides.rawBody ?? JSON.stringify(payload);
  const ts = overrides.timestampSeconds ?? NOW - 10;
  const sig = overrides.signatureHex ?? signChannelWebhook(rawBody, ts, overrides.webhookSecret ?? SECRET);
  return {
    channel: "voice_ai",
    batchId: "batch-voice-1",
    tenantId: "tenant-acme",
    country: "gb",
    rawBody,
    signatureHex: sig,
    timestampSeconds: ts,
    nowSeconds: NOW,
    webhookSecret: SECRET,
    maxClockSkewSeconds: 300,
    ssoClaim: { sub: "agent-01", tenant: "tenant-acme", expSeconds: NOW + 600 },
    maxCostUsd: 0.5,
    trustedHosts: ["bbc.co.uk"],
    ...overrides,
  };
}

describe("Channel integration adapter (CX / Voice AI / Chat AI / CCaaS)", () => {
  it("1_normal_channel_handoff: verifies HMAC + SSO, redacts PII under gb pack, and dispatches once", async () => {
    const dispatched: string[] = [];
    const req = makeSignedRequest({
      dispatch: async (report) => {
        dispatched.push(report.checkpointSha256);
      },
    });
    const res = await evaluateChannelHandoff(req);
    expect(res.channel).toBe("voice_ai");
    expect(res.sessionId).toBe("sess-101");
    expect(res.ssoSubject).toBe("agent-01");
    expect(res.batchReport.entries[0].redacted).toBe(true);
    expect(res.batchReport.entries[0].sanitizedText).not.toContain("john.smith@example.co.uk");
    expect(dispatched).toEqual([res.batchReport.checkpointSha256]);
  });

  it("2_empty_payload: rejects blank body, missing signature, or empty events array", async () => {
    await expect(evaluateChannelHandoff(makeSignedRequest({ rawBody: "   ", signatureHex: "00" }))).rejects.toThrow(
      StreamValidationError
    );
    await expect(evaluateChannelHandoff(makeSignedRequest({ signatureHex: "" }))).rejects.toThrow(ChannelAuthError);
    const emptyEventsBody = JSON.stringify({ sessionId: "sess-empty", events: [] });
    await expect(
      evaluateChannelHandoff(
        makeSignedRequest({
          rawBody: emptyEventsBody,
          signatureHex: signChannelWebhook(emptyEventsBody, NOW - 10, SECRET),
        })
      )
    ).rejects.toThrow(StreamValidationError);
  });

  it("3_malformed_signature_and_sso: rejects tampered HMAC, bad JSON, or mismatched SSO tenant", async () => {
    const reqBadSig = makeSignedRequest({ signatureHex: "deadbeef".repeat(8) });
    await expect(evaluateChannelHandoff(reqBadSig)).rejects.toThrow(ChannelAuthError);

    const reqBadTenant = makeSignedRequest({
      ssoClaim: { sub: "agent-01", tenant: "tenant-other", expSeconds: NOW + 600 },
    });
    await expect(evaluateChannelHandoff(reqBadTenant)).rejects.toThrow(ChannelAuthError);

    const badJson = "{not-json";
    await expect(
      evaluateChannelHandoff(
        makeSignedRequest({
          rawBody: badJson,
          signatureHex: signChannelWebhook(badJson, NOW - 10, SECRET),
        })
      )
    ).rejects.toThrow(StreamValidationError);
  });

  it("4_boundary_clock_skew: accepts exact 300s skew and rejects 301s replay window", async () => {
    const rawBody = JSON.stringify({
      sessionId: "sess-bound",
      events: [{ eventId: "b1", text: "Clean event", sourceUrl: "https://www.bbc.co.uk/1", confidence: 0.9, costUsd: 0.01 }],
    });
    const exactTs = NOW - 300;
    const ok = await evaluateChannelHandoff(
      makeSignedRequest({
        rawBody,
        timestampSeconds: exactTs,
        signatureHex: createHmac("sha256", SECRET).update(`${exactTs}.${rawBody}`).digest("hex"),
      })
    );
    expect(ok.batchReport.materializedCount).toBe(1);

    const staleTs = NOW - 301;
    await expect(
      evaluateChannelHandoff(
        makeSignedRequest({
          rawBody,
          timestampSeconds: staleTs,
          signatureHex: createHmac("sha256", SECRET).update(`${staleTs}.${rawBody}`).digest("hex"),
        })
      )
    ).rejects.toThrow(/clock skew/i);
  });

  it("5_dependency_dispatch_failure: wraps dispatch failure with ChannelDispatchError preserving checkpointSha256", async () => {
    const req = makeSignedRequest({
      dispatch: async () => {
        throw new Error("downstream webhook 504 timeout");
      },
    });
    let caught: unknown;
    try {
      await evaluateChannelHandoff(req);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ChannelDispatchError);
    const err = caught as ChannelDispatchError;
    expect(err.checkpointSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(err.message).toMatch(/504 timeout/);
  });

  it("6_property_and_load_budget: validates invariant SHA-256 digest and p95 < 16ms across 200 handoffs", async () => {
    const bench = await evaluateChannelBenchmark(200);
    expect(bench.totalHandoffs).toBe(200);
    expect(bench.passed).toBe(200);
    expect(bench.p95Ms).toBeLessThan(16);
  });
});
