//! Parity: the crate must agree with the original `verifyWebhookSignature` on every case of `fixtures/verify_webhook_signature.json`.
use serde_json::Value;

/// One case. `args` holds the arguments of the original function, in order.
/// An input that the crate refuses must give `Err`.
fn run_case(args: &[Value]) -> Result<Value, String> {
    let raw_body = args[0].as_str().ok_or("raw_body")?;
    let signature_hex = args[1].as_str().ok_or("signature_hex")?;
    let timestamp_seconds = args[2].as_i64().ok_or("timestamp_seconds")?;
    let now_seconds = args[3].as_i64().ok_or("now_seconds")?;
    let secret = args[4].as_str().ok_or("secret")?;
    let max_skew_seconds = args[5].as_i64().ok_or("max_skew_seconds")?;
    verify_webhook_signature::verify_webhook_signature(
        raw_body,
        signature_hex,
        timestamp_seconds,
        now_seconds,
        secret,
        max_skew_seconds,
    )
    .map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) if x.is_f64() || y.is_f64() => {
            match (x.as_f64(), y.as_f64()) {
                (Some(x), Some(y)) => (x - y).abs() <= 1e-9 * x.abs().max(y.abs()).max(1.0),
                _ => false,
            }
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

#[test]
fn parity_with_the_original_on_every_case() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/verify_webhook_signature.json"
    );
    let text = std::fs::read_to_string(path).expect("the fixtures file");
    let data: Value = serde_json::from_str(&text).expect("valid JSON");
    let cases = data["cases"].as_array().expect("a list of cases");
    assert!(cases.len() >= 10, "only {} cases", cases.len());
    for case in cases {
        let args = case["args"].as_array().expect("a list of arguments");
        match (run_case(args), case.get("expected")) {
            (Ok(got), Some(want)) => {
                assert!(same(&got, want), "{}: got {got}, want {want}", case["name"])
            }
            (Err(_), None) => {}
            (got, want) => panic!("{}: got {got:?}, want {want:?}", case["name"]),
        }
    }
}
