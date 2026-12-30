use verify_webhook_signature::*;

#[test]
fn normal_valid_signature_passes() {
    // Known HMAC-SHA256("test-secret", "1700000000.{\"event\":\"ping\"}")
    let sig = "cd7e71ba36756efbc3413b1b978c6d70974f1afd9b6de4693a6d0fc5937eb6f9";
    assert_eq!(
        verify_webhook_signature(
            "{\"event\":\"ping\"}",
            sig,
            1700000000,
            1700000010,
            "test-secret",
            300
        ),
        Ok(())
    );
}

#[test]
fn empty_body_is_refused() {
    let sig = "0".repeat(64);
    assert_eq!(
        verify_webhook_signature("   \n\t ", &sig, 1700000000, 1700000000, "secret", 300),
        Err(WebhookSignatureError::EmptyBody)
    );
}

#[test]
fn invalid_signature_format_and_empty_secret_are_refused() {
    assert_eq!(
        verify_webhook_signature("{\"ok\":true}", "abc123", 10, 10, "secret", 60),
        Err(WebhookSignatureError::MalformedSignature)
    );
    let sig = "a".repeat(64);
    assert_eq!(
        verify_webhook_signature("{\"ok\":true}", &sig, 10, 10, "", 60),
        Err(WebhookSignatureError::MalformedSignature)
    );
}

#[test]
fn limit_clock_skew_boundary_and_exceeded() {
    let sig = "cd7e71ba36756efbc3413b1b978c6d70974f1afd9b6de4693a6d0fc5937eb6f9";
    assert_eq!(
        verify_webhook_signature(
            "{\"event\":\"ping\"}",
            sig,
            1700000000,
            1700000300,
            "test-secret",
            300
        ),
        Ok(())
    );
    assert_eq!(
        verify_webhook_signature(
            "{\"event\":\"ping\"}",
            sig,
            1700000000,
            1700000301,
            "test-secret",
            300
        ),
        Err(WebhookSignatureError::ClockSkewExceeded {
            max_skew_seconds: 300
        })
    );
}

#[test]
fn negative_skew_and_overflow_timestamp_are_refused() {
    let sig = "a".repeat(64);
    assert_eq!(
        verify_webhook_signature("body", &sig, 100, 100, "secret", -1),
        Err(WebhookSignatureError::InvalidTimestampConfig)
    );
    assert_eq!(
        verify_webhook_signature("body", &sig, i64::MIN, i64::MAX, "secret", 300),
        Err(WebhookSignatureError::InvalidTimestampConfig)
    );
}

#[test]
fn invalid_wrong_signature_is_refused() {
    let wrong = "0".repeat(64);
    assert_eq!(
        verify_webhook_signature(
            "{\"event\":\"ping\"}",
            &wrong,
            1700000000,
            1700000000,
            "test-secret",
            300
        ),
        Err(WebhookSignatureError::SignatureMismatch)
    );
}
