//! Exact preconditions for structured PatchEdit, checked against the bytes used by Edit.

use super::{normalize_file, split_lines, ToolError};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExpectedRange {
    start_line: usize,
    end_line: usize,
    expected_text: String,
}

pub fn check_expected_ranges(live: &[u8], guards: Option<&Value>) -> Result<(), ToolError> {
    // Legacy line-oriented Edit calls retain their existing contract.
    let Some(guards) = guards else { return Ok(()) };
    let ranges: Vec<ExpectedRange> = serde_json::from_value(guards.clone()).map_err(|_| {
        ToolError::new(
            "INVALID_ARGUMENT",
            "expectedRanges must contain startLine, endLine and expectedText",
        )
    })?;
    if ranges.len() > 200
        || ranges.iter().map(|r| r.expected_text.len()).sum::<usize>() > 256 * 1024
    {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            "expectedRanges exceeds 200 ranges or 256 KiB of text; use a smaller edit",
        ));
    }
    let file = normalize_file(live);
    let lines = split_lines(&file.text);
    for range in ranges {
        let start = range.start_line;
        let end = range.end_line;
        if start == 0 || end < start || end > lines.len() {
            return Err(ToolError::new("EDIT_RANGE_INVALID", format!("expected range {start}-{end} is outside 1-{}; Read the target range before retrying", lines.len())));
        }
        // Accept LF/CRLF and one terminal line ending; preserve all other whitespace.
        let expected = range.expected_text.replace("\r\n", "\n");
        let expected = expected.strip_suffix('\n').unwrap_or(&expected);
        let actual = &lines[start - 1..end];
        if actual.join("\n") != expected {
            let mut truncated = actual.len() > 40;
            let shown: Vec<Value> = actual.iter().take(40).enumerate().map(|(i, text)| {
                let clipped = text.chars().count() > 512;
                truncated |= clipped;
                json!({ "line": start + i, "text": text.chars().take(512).collect::<String>(), "clipped": clipped })
            }).collect();
            return Err(ToolError::new("EDIT_CONTENT_MISMATCH", format!("Original text does not match lines {start}-{end}; no changes were written. Read the intended target and correct both the line range and expectedText; do not copy unrelated revealed text just to pass validation."))
                .with_extra(json!({ "startLine": start, "endLine": end, "actualLines": shown, "truncated": truncated })));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn guarded_edit_dispatch_preserves_bytes_on_wrong_replacement_and_uses_original_coordinates(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.js");
        let original = b"\xef\xbb\xbf  rise: 3.0,\r\nconst P = x => x;\r\nremove_me();\r\n";
        std::fs::write(&path, original).unwrap();
        let tag = super::super::tag_of_lf_text(&normalize_file(original).text);
        let mut args = json!({
            "path": "sample.js", "tag": tag,
            "ops": "PUT 2.=2:\n+  rise: 4.2,",
            "expectedRanges": [{"startLine":2,"endLine":2,"expectedText":"  rise: 3.0,"}]
        });
        let result = crate::tools::execute_tool(Some(dir.path()), None, "Edit", &args, 5000).await;
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("EDIT_CONTENT_MISMATCH"));
        assert_eq!(std::fs::read(&path).unwrap(), original);

        args["ops"] = json!("PUT <2:\n+// header\nPUT 1.=1:\n+  rise: 4.2,\nCUT 3.=3");
        args["expectedRanges"] = json!([
            {"startLine":1,"endLine":1,"expectedText":"  rise: 3.0,"},
            {"startLine":3,"endLine":3,"expectedText":"remove_me();"}
        ]);
        let result = crate::tools::execute_tool(Some(dir.path()), None, "Edit", &args, 5000).await;
        assert!(result.ok, "{:?}", result.content);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"\xef\xbb\xbf  rise: 4.2,\r\n// header\r\nconst P = x => x;\r\n"
        );
    }

    #[test]
    fn guarded_edit_bounds_mismatch_previews_and_payloads() {
        let live = (0..41)
            .map(|_| "界".repeat(513))
            .collect::<Vec<_>>()
            .join("\n");
        let guards = json!([{"startLine":1,"endLine":41,"expectedText":"wrong"}]);
        let err = check_expected_ranges(live.as_bytes(), Some(&guards)).unwrap_err();
        assert_eq!(err.extra["truncated"], true);
        assert_eq!(err.extra["actualLines"].as_array().unwrap().len(), 40);
        assert_eq!(
            err.extra["actualLines"][0]["text"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            512
        );
        assert_eq!(err.extra["actualLines"][0]["clipped"], true);
        let guards = json!([{"startLine":1,"endLine":1,"expectedText":"x".repeat(256 * 1024 + 1)}]);
        assert_eq!(
            check_expected_ranges(b"x", Some(&guards)).unwrap_err().code,
            "INVALID_ARGUMENT"
        );
        let guards = json!(vec![
            json!({"startLine":1,"endLine":1,"expectedText":"x"});
            201
        ]);
        assert_eq!(
            check_expected_ranges(b"x", Some(&guards)).unwrap_err().code,
            "INVALID_ARGUMENT"
        );
    }

    #[test]
    fn guarded_edit_rejects_wrong_lines_atomically_and_accepts_corrected_ranges() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.js");
        let original = b"  rise: 3.0,\r\nconst P = x => x;\r\nremove_me();\r\n";
        std::fs::write(&path, original).unwrap();
        let tag = super::super::tag_of_lf_text(&normalize_file(original).text);
        let mut args = json!({
            "path": "sample.js", "tag": tag,
            "ops": "PUT 1.=1:\n+  rise: 4.2,\nCUT 2.=2",
            "expectedRanges": [
                {"startLine": 1, "endLine": 1, "expectedText": "  rise: 3.0,"},
                {"startLine": 2, "endLine": 2, "expectedText": "remove_me();"}
            ]
        });
        let err = crate::tools::tool_edit(Some(dir.path()), None, &args, false, None).unwrap_err();
        assert_eq!(err.code, "EDIT_CONTENT_MISMATCH");
        assert_eq!(err.extra["actualLines"][0]["text"], "const P = x => x;");
        assert_eq!(std::fs::read(&path).unwrap(), original);
        args["ops"] = json!("PUT 1.=1:\n+  rise: 4.2,\nCUT 3.=3");
        args["expectedRanges"][1]["startLine"] = json!(3);
        args["expectedRanges"][1]["endLine"] = json!(3);
        crate::tools::tool_edit(Some(dir.path()), None, &args, false, None).unwrap();
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"  rise: 4.2,\r\nconst P = x => x;\r\n"
        );
    }

    #[test]
    fn guarded_edit_matches_exact_text_except_line_endings() {
        let guards = |text: &str| json!([{"startLine": 1, "endLine": 2, "expectedText": text}]);
        for text in ["  a\nb", "  a\nb\n", "  a\r\nb\r\n"] {
            check_expected_ranges(b"\xef\xbb\xbf  a\r\nb\r\n", Some(&guards(text))).unwrap();
        }
        for text in ["a\nb", "  a\nb ", "1:  a\n2:b", "  a"] {
            assert_eq!(
                check_expected_ranges(b"  a\nb\n", Some(&guards(text)))
                    .unwrap_err()
                    .code,
                "EDIT_CONTENT_MISMATCH"
            );
        }
        check_expected_ranges(
            b"a\n\nb",
            Some(&json!([{"startLine":2,"endLine":2,"expectedText":""}])),
        )
        .unwrap();
        for value in [
            Value::Null,
            json!([{"startLine": 1, "endLine": 1}]),
            json!([{"startLine": -1,"endLine":1,"expectedText":"a"}]),
        ] {
            assert_eq!(
                check_expected_ranges(b"a", Some(&value)).unwrap_err().code,
                "INVALID_ARGUMENT"
            );
        }
        assert_eq!(
            check_expected_ranges(b"a", Some(&guards("a")))
                .unwrap_err()
                .code,
            "EDIT_RANGE_INVALID"
        );
    }
}
