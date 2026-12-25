use serde_json::Value;

fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        !text.trim().is_empty()
            && text.len() <= 128
            && !text.bytes().any(|byte| byte < 32 || byte == 127)
    })
}

pub(super) fn label(value: &Value) -> bool {
    text(value)
        || value
            .as_object()
            .is_some_and(|labels| labels.len() == 2 && text(&value["en"]) && text(&value["zh-CN"]))
}
