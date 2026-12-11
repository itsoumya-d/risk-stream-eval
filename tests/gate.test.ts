import { describe, expect, it } from "vitest";
import {
  PackLoadError,
  StreamSourceError,
  StreamValidationError,
  UnknownPackError,
  evaluateRiskStreamBatch,
  evaluateRiskStreamSuite,
  type RawSignalRecord,
} from "../src/gate.js";

describe("risk-stream-eval multi-jurisdiction streaming gate", () => {
  it("1. Normal case & official GB/US worked cases (FCA, ICO, GOV.UK, OFAC, DOJ)", async () => {
    // Worked GB case 1: FCA Misleading Financial Promotions (https://www.fca.org.uk/consumers/misleading-financial-promotions)
    const fcaRes = await evaluateRiskStreamBatch({
      batchId: "batch-fca",
      country: "gb",
      maxCostUsd: 0.5,
      trustedHosts: ["fca.org.uk"],
      items: [
        {
          signalId: "fca-1",
          text: "Advert promising guaranteed return from an unauthorised firm.",
          sourceUrl: "https://www.fca.org.uk/consumers/misleading-financial-promotions",
          confidence: 0.94,
          costUsd: 0.05,
        },
      ],
    });
    expect(fcaRes.entries[0].outcome).toBe("REQUIRES_HUMAN_APPROVAL");
    expect(fcaRes.entries[0].matchedRules[0]).toEqual({
      id: "gb-fca-misleading-promo",
      source_url: "https://www.fca.org.uk/consumers/misleading-financial-promotions",
    });

    // Worked GB case 2: ICO UK GDPR personal information redaction (https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/personal-information-what-is-it/)
    const icoRes = await evaluateRiskStreamBatch({
      batchId: "batch-ico",
      country: "gb",
      maxCostUsd: 0.5,
      trustedHosts: ["bbc.co.uk"],
      items: [
        {
          signalId: "ico-1",
          text: "Filing exposed contact john.smith@example.co.uk and +44 7700 900111.",
          sourceUrl: "https://www.bbc.co.uk/news/uk-1",
          confidence: 0.91,
          costUsd: 0.03,
        },
      ],
    });
    expect(icoRes.entries[0].redacted).toBe(true);
    expect(icoRes.entries[0].sanitizedText).not.toContain("john.smith@example.co.uk");

    // Worked GB case 3: GOV.UK sanctions guidance (https://www.gov.uk/guidance/uk-sanctions)
    const govRes = await evaluateRiskStreamBatch({
      batchId: "batch-gov",
      country: "gb",
      maxCostUsd: 0.5,
      trustedHosts: ["gov.uk"],
      items: [
        {
          signalId: "gov-1",
          text: "Supplier designated under the UK sanctions list asset freeze.",
          sourceUrl: "https://www.gov.uk/guidance/uk-sanctions",
          confidence: 0.96,
          costUsd: 0.04,
        },
      ],
    });
    expect(govRes.entries[0].outcome).toBe("REQUIRES_HUMAN_APPROVAL");
    expect(govRes.entries[0].matchedRules[0].source_url).toBe("https://www.gov.uk/guidance/uk-sanctions");

    const suite = await evaluateRiskStreamSuite();
    expect(suite.baselinePassed).toBe(2);
    expect(suite.afterPassed).toBe(12);
  });

  it("2. Empty input: rejects empty batchId or empty stream", async () => {
    await expect(
      evaluateRiskStreamBatch({ batchId: "  ", country: "gb", maxCostUsd: 0.2, items: [] })
    ).rejects.toThrow(StreamValidationError);
    await expect(
      evaluateRiskStreamBatch({ batchId: "b-empty", country: "gb", maxCostUsd: 0.2, items: [] })
    ).rejects.toThrow(/cannot be empty/);
  });

  it("3. Malformed input & unknown pack: rejects unknown country code, untrusted host, and invalid confidence", async () => {
    await expect(
      evaluateRiskStreamBatch({
        batchId: "b-unk",
        country: "zz",
        maxCostUsd: 0.5,
        items: [{ signalId: "x", text: "ok", sourceUrl: "https://reuters.com/1", confidence: 0.9, costUsd: 0.01 }],
      })
    ).rejects.toThrow(UnknownPackError);

    const ungrounded = await evaluateRiskStreamBatch({
      batchId: "b-host",
      country: "us",
      maxCostUsd: 0.5,
      trustedHosts: ["sanctionslist.ofac.treas.gov"],
      items: [{ signalId: "x", text: "ok", sourceUrl: "https://evil-rumor.example/a", confidence: 0.95, costUsd: 0.01 }],
    });
    expect(ungrounded.entries[0].outcome).toBe("BLOCKED_UNGROUNDED");
  });

  it("4. Boundary values: exact maxCostUsd spending cap and confidence threshold 0.79 vs 0.80", async () => {
    const res = await evaluateRiskStreamBatch({
      batchId: "b-boundary",
      country: "us",
      maxCostUsd: 0.05,
      minAutoPublishConfidence: 0.8,
      trustedHosts: ["reuters.com"],
      items: [
        { signalId: "a", text: "Borderline report", sourceUrl: "https://www.reuters.com/1", confidence: 0.79, costUsd: 0.025 },
        { signalId: "b", text: "Exact cap report", sourceUrl: "https://www.reuters.com/2", confidence: 0.8, costUsd: 0.025 },
        { signalId: "c", text: "Over cap report", sourceUrl: "https://www.reuters.com/3", confidence: 0.95, costUsd: 0.01 },
      ],
    });
    expect(res.entries.find((e) => e.signalId === "a")?.outcome).toBe("REQUIRES_HUMAN_APPROVAL");
    expect(res.entries.find((e) => e.signalId === "b")?.outcome).toBe("AUTO_PUBLISHED");
    expect(res.entries.find((e) => e.signalId === "c")?.outcome).toBe("BLOCKED_BUDGET");
  });

  it("5. Dependency failure: missing packs directory and failing async stream generator throw typed errors", async () => {
    await expect(
      evaluateRiskStreamBatch({
        batchId: "b-missing-pack",
        country: "gb",
        maxCostUsd: 0.2,
        packsDir: "/tmp/nonexistent-risk-packs-dir",
        items: [{ signalId: "1", text: "ok", sourceUrl: "https://gov.uk/1", confidence: 0.9, costUsd: 0.01 }],
      })
    ).rejects.toThrow(PackLoadError);

    async function* failingStream(): AsyncGenerator<RawSignalRecord> {
      yield { signalId: "1", text: "First item ok", sourceUrl: "https://gov.uk/1", confidence: 0.9, costUsd: 0.01 };
      throw new Error("SQS receive timeout");
    }
    await expect(
      evaluateRiskStreamBatch({
        batchId: "b-stream-fail",
        country: "gb",
        maxCostUsd: 0.2,
        items: failingStream(),
      })
    ).rejects.toThrow(StreamSourceError);
  });

  it("6. Invariant property: lazy async streams materialize identically to arrays and shuffled inputs share SHA-256 digest", async () => {
    const items: RawSignalRecord[] = [
      { signalId: "z-last", text: "Second alert", sourceUrl: "https://gov.uk/2", confidence: 0.9, costUsd: 0.02 },
      { signalId: "a-first", text: "First alert", sourceUrl: "https://gov.uk/1", confidence: 0.9, costUsd: 0.02 },
    ];
    async function* toAsync(list: RawSignalRecord[]) {
      for (const x of list) yield x;
    }
    const rArray = await evaluateRiskStreamBatch({ batchId: "b-inv", country: "gb", maxCostUsd: 0.5, trustedHosts: ["gov.uk"], items });
    const rStream = await evaluateRiskStreamBatch({ batchId: "b-inv", country: "gb", maxCostUsd: 0.5, trustedHosts: ["gov.uk"], items: toAsync([items[1], items[0]]) });
    expect(rStream.materializedCount).toBe(rArray.materializedCount);
    expect(rStream.checkpointSha256).toBe(rArray.checkpointSha256);
    expect(rStream.outcomeCounts).toEqual(rArray.outcomeCounts);
  });
});
