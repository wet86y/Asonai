// 仅在测试中核对历史回执的请求归属。
fn restore_request_id(
    result: Option<serde_json::Value>,
    id: u64,
    request_id: &str,
) -> Result<serde_json::Value, String> {
    let mut value = result.ok_or("特权宿主没有返回操作结果。")?;
    if value["protocol_version"] != 1
        || value["request_id"] != format!("permission-{id}")
        || !value["ok"].is_boolean()
    {
        return Err("特权宿主原生回执不匹配，结果未知。".into());
    }
    value["request_id"] = request_id.into();
    Ok(value)
}
#[cfg(test)]
mod tests {
    #[test]
    fn private_reply_preserves_unknown_and_checks_inner_id() {
        let reply = serde_json::json!({"protocol_version":1,"request_id":"permission-3","ok":false,"outcome_unknown":true});
        assert!(super::restore_request_id(Some(reply.clone()), 4, "original").is_err());
        let restored = super::restore_request_id(Some(reply), 3, "original").unwrap();
        assert_eq!(restored["request_id"], "original");
        assert_eq!(restored["outcome_unknown"], true);
    }
}
