//! Validates HMAC-SHA256 webhook signatures in constant time with bounded clock skew. The Rust version of `verifyWebhookSignature` in `src/channel_adapter.ts`.
#![forbid(unsafe_code)]

use std::fmt;

/// Refusal reasons returned by [`verify_webhook_signature`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebhookSignatureError {
    /// The raw webhook body is empty or contains only whitespace.
    EmptyBody,
    /// The secret or hex signature is missing, wrong length, or non-hexadecimal.
    MalformedSignature,
    /// Timestamp subtraction overflowed `i64`, or `max_skew_seconds` is negative.
    InvalidTimestampConfig,
    /// The absolute difference between `now_seconds` and `timestamp_seconds` exceeded `max_skew_seconds`.
    ClockSkewExceeded {
        /// Configured clock-skew limit in seconds.
        max_skew_seconds: i64,
    },
    /// The computed HMAC-SHA256 digest did not match the supplied signature.
    SignatureMismatch,
}

impl fmt::Display for WebhookSignatureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyBody => write!(f, "Webhook rawBody cannot be empty"),
            Self::MalformedSignature => {
                write!(f, "Missing or malformed SHA-256 webhook signature")
            }
            Self::InvalidTimestampConfig => {
                write!(f, "Invalid timestamp or clock skew configuration")
            }
            Self::ClockSkewExceeded { max_skew_seconds } => write!(
                f,
                "Webhook timestamp outside {max_skew_seconds}s clock skew window"
            ),
            Self::SignatureMismatch => write!(f, "Webhook HMAC-SHA256 signature mismatch"),
        }
    }
}

impl std::error::Error for WebhookSignatureError {}

/// Validates `<timestamp_seconds>.<raw_body>` against a 64-character HMAC-SHA256 hex signature
/// using constant-time byte comparison and a bounded clock-skew window.
pub fn verify_webhook_signature(
    raw_body: &str,
    signature_hex: &str,
    timestamp_seconds: i64,
    now_seconds: i64,
    secret: &str,
    max_skew_seconds: i64,
) -> Result<(), WebhookSignatureError> {
    if raw_body.trim().is_empty() {
        return Err(WebhookSignatureError::EmptyBody);
    }
    if secret.is_empty() {
        return Err(WebhookSignatureError::MalformedSignature);
    }
    let actual = decode_hex_32(signature_hex).ok_or(WebhookSignatureError::MalformedSignature)?;
    if max_skew_seconds < 0 {
        return Err(WebhookSignatureError::InvalidTimestampConfig);
    }
    let delta = now_seconds
        .checked_sub(timestamp_seconds)
        .and_then(i64::checked_abs)
        .ok_or(WebhookSignatureError::InvalidTimestampConfig)?;
    if delta > max_skew_seconds {
        return Err(WebhookSignatureError::ClockSkewExceeded { max_skew_seconds });
    }

    let message = format!("{timestamp_seconds}.{raw_body}");
    let expected = hmac_sha256(secret.as_bytes(), message.as_bytes());
    if !constant_time_eq_32(&actual, &expected) {
        return Err(WebhookSignatureError::SignatureMismatch);
    }
    Ok(())
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = decode_hex_nibble(*bytes.get(idx * 2)?)?;
        let lo = decode_hex_nibble(*bytes.get(idx * 2 + 1)?)?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, slot) in w.iter_mut().take(16).enumerate() {
            let offset = i * 4;
            if let (Some(&b0), Some(&b1), Some(&b2), Some(&b3)) = (
                block.get(offset),
                block.get(offset + 1),
                block.get(offset + 2),
                block.get(offset + 3),
            ) {
                *slot = u32::from_be_bytes([b0, b1, b2, b3]);
            }
        }
        for i in 16..64 {
            let w15 = w[i - 15];
            let w2 = w[i - 2];
            let s0 = w15.rotate_right(7) ^ w15.rotate_right(18) ^ (w15 >> 3);
            let s1 = w2.rotate_right(17) ^ w2.rotate_right(19) ^ (w2 >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        let bytes = word.to_be_bytes();
        out[i * 4..i * 4 + 4].copy_from_slice(&bytes);
    }
    out
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Vec::with_capacity(64 + message.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(message);
    let inner_hash = sha256(&inner);

    let mut outer = [0u8; 96];
    outer[..64].copy_from_slice(&opad);
    outer[64..].copy_from_slice(&inner_hash);
    sha256(&outer)
}
