# Notes: verify_webhook_signature

Validates `<timestamp>.<rawBody>` HMAC-SHA256 webhook signatures in constant time with bounded clock-skew checks, matching `src/channel_adapter.ts:verifyWebhookSignature` using only the Rust standard library.

## Design decisions

1. **Zero external dependencies with `#![forbid(unsafe_code)]`**: SHA-256 and HMAC-SHA256 are implemented directly in ~110 lines of safe Rust so the core builds cleanly without extra crates or native OpenSSL bindings.
2. **Checked `i64` arithmetic for clock skew**: `now_seconds.checked_sub(timestamp_seconds).and_then(i64::checked_abs)` turns extreme timestamp differences (including `i64::MIN` subtraction) into `InvalidTimestampConfig` instead of overflowing or panicking.
3. **Constant-time 32-byte digest comparison**: `constant_time_eq_32` accumulates XOR differences across all 32 bytes without early return, mirroring Node's `timingSafeEqual`.

## Interviewer questions

1. Q: Why hash keys longer than 64 bytes inside `hmac_sha256`?
   A: RFC 2104 specifies that HMAC-SHA256 uses a 64-byte block size; keys longer than the block size are hashed once with SHA-256 and zero-padded to 64 bytes before XORing with `ipad` and `opad`.
2. Q: How do you handle uppercase hex signatures and Unicode bodies?
   A: `decode_hex_nibble` accepts both `a-f` and `A-F` for exact 64-character inputs, and `format!("{timestamp_seconds}.{raw_body}")` signs the UTF-8 byte sequence directly so it matches Node's `createHmac("sha256", secret).update(...)`.
3. Q: What refuses a replayed or forged webhook before parsing JSON?
   A: Requests outside `max_skew_seconds` fail with `ClockSkewExceeded`, malformed/empty secrets or signatures fail with `MalformedSignature`, and any bit difference in the digest fails with `SignatureMismatch`.
