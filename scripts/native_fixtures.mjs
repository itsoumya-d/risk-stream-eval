// Runs the original `verifyWebhookSignature` of this repo and writes fixtures/verify_webhook_signature.json.
// The Rust core in rust/verify_webhook_signature must give the same answer for every case.
import { mkdirSync, writeFileSync } from "node:fs";
import * as original from "../src/channel_adapter.ts";

const verifyWebhookSignature = original.verifyWebhookSignature ?? original.default?.verifyWebhookSignature;

import { createHmac } from "node:crypto";

function sig(rawBody, ts, secret) {
  return createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
}

// Each case: ["short_name", [first argument, second argument, ...]].
const CASES = [
  ["valid_basic", ['{"event":"ping"}', sig('{"event":"ping"}', 1700000000, "test-secret"), 1700000000, 1700000010, "test-secret", 300]],
  ["valid_uppercase_hex", ['{"sessionId":"s1"}', sig('{"sessionId":"s1"}', 1700000100, "key-alpha").toUpperCase(), 1700000100, 1700000150, "key-alpha", 300]],
  ["valid_past_skew_boundary", ['{"ok":true}', sig('{"ok":true}', 1700000000, "sec-1"), 1700000000, 1700000300, "sec-1", 300]],
  ["valid_future_skew_boundary", ['{"dir":"fwd"}', sig('{"dir":"fwd"}', 1700000600, "sec-2"), 1700000600, 1700000300, "sec-2", 300]],
  ["valid_custom_skew", ['payload=42', sig('payload=42', 1700001000, "whsec_demo"), 1700001000, 1700001060, "whsec_demo", 60]],
  ["valid_multiline_body", ['line1\nline2\nline3', sig('line1\nline2\nline3', 1700002000, "k"), 1700002000, 1700002005, "k", 10]],
  ["unicode_valid_body", ['{"msg":"café 日本語 🔐"}', sig('{"msg":"café 日本語 🔐"}', 1700003000, "u-secret"), 1700003000, 1700003000, "u-secret", 30]],
  ["zero_max_skew_exact", ['{"exact":1}', sig('{"exact":1}', 1700004000, "exact-key"), 1700004000, 1700004000, "exact-key", 0]],
  ["empty_raw_body", ["   \t\n  ", sig("   \t\n  ", 1700000000, "s"), 1700000000, 1700000000, "s", 300]],
  ["invalid_empty_secret", ['{"a":1}', sig('{"a":1}', 1700000000, "s"), 1700000000, 1700000000, "", 300]],
  ["invalid_malformed_hex", ['{"a":1}', "not-a-valid-hex-signature", 1700000000, 1700000000, "s", 300]],
  ["invalid_wrong_signature", ['{"a":1}', sig('{"a":2}', 1700000000, "s"), 1700000000, 1700000000, "s", 300]],
  ["limit_clock_skew_exceeded", ['{"a":1}', sig('{"a":1}', 1700000000, "s"), 1700000000, 1700000301, "s", 300]],
  ["negative_max_skew", ['{"a":1}', sig('{"a":1}', 1700000000, "s"), 1700000000, 1700000000, "s", -1]],
];

// Calls the original function with the arguments of one case.
function call(args) {
  return verifyWebhookSignature(...args);
}

const cases = CASES.map(([name, args]) => {
  const given = JSON.parse(JSON.stringify(args));
  try {
    return { name, args: given, expected: call(args) ?? null };
  } catch (error) {
    return { name, args: given, error: error.name };
  }
});
const data = { unit: "verify_webhook_signature", source: "src/channel_adapter.ts:verifyWebhookSignature", cases };
mkdirSync(new URL("../fixtures/", import.meta.url), { recursive: true });
writeFileSync(new URL("../fixtures/verify_webhook_signature.json", import.meta.url), JSON.stringify(data, null, 2) + "\n");
process.stdout.write(`${cases.length} cases written to fixtures/verify_webhook_signature.json\n`);
