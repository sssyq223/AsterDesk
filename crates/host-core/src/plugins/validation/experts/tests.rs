use std::fs;
use std::path::Path;

use serde_json::{json, Value};
use tempfile::tempdir;

use crate::plugins::{install_preflight, make_zip, PluginManager, PluginManifest};

fn manifest(version: Value) -> Value {
    json!({
        "schemaVersion":1, "id":"test.review", "name":"Review", "version":"1", "main":"main.js",
        "permissions":["agent.expert"],
        "contributes":{"experts":[{"id":"review", "label":"Review", "latest":"2.0", "versions":{"1":{}, "2.0":version}}]}
    })
}

fn read(root: &Path, value: &Value) -> anyhow::Result<PluginManifest> {
    fs::write(root.join("manifest.json"), serde_json::to_vec(value)?)?;
    fs::write(root.join("main.js"), "throw new Error('must not execute')")?;
    PluginManager::read_manifest(root)
}

fn rejects(root: &Path, value: &Value, reason: &str) {
    let msg = read(root, value).unwrap_err().to_string();
    assert!(
        msg.starts_with("PLUGIN_INVALID:") && msg.contains(reason),
        "{msg}; expected {reason}"
    );
}

#[test]
fn experts_require_their_own_permission_and_grants_stay_in_version() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("check.md"), "Review").unwrap();
    let mut data = manifest(json!({
        "entry":"main.js", "promptFile":"check.md", "skills":["check.md"],
        "baseModes":{"allowed":["agent"],"preferred":"agent"},
        "privateTools":[{"name":"audit","description":"Check"}],
        "privateMcpServers":[{"id":"helper","transport":"stdio","command":"./main.js","env":{"MODE":{"setting":"mode"}}}],
        "subagents":{"local":[{"name":"reader","description":"Read","tools":["audit"],"promptFile":"check.md"}]},
        "roles":{"reader":{"skills":["check.md"]},"main":{"mcp":["helper"]}},
        "checks":[{"id":"ready","appliesTo":["planDraft","goalStage","delivery"]}]
    }));
    read(root, &data).unwrap();
    data["contributes"]["experts"][0]["versions"]["1"] =
        json!({"roles":{"main":{"tools":["audit"]}}});
    rejects(root, &data, "undeclared");
    data["permissions"] = json!(["agent.extension", "agent.prompt.inject", "mcp.server.local"]);
    rejects(root, &data, "agent.expert");
    data["contributes"]["experts"] = json!([]);
    read(root, &data).unwrap();
}

#[test]
fn experts_reject_bad_versions_ambiguous_names_and_unknown_grants() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for (field, value) in [
        ("latest", json!("missing")),
        ("id", json!("constructor")),
        ("id", json!("Upper")),
        ("versions", json!({"2.0":{}, "prototype":{}})),
        ("versions", json!({})),
    ] {
        let mut data = manifest(json!({}));
        data["contributes"]["experts"][0][field] = value;
        rejects(root, &data, "expert");
    }
    for version in [
        json!({"baseModes":{"allowed":["ptc"], "preferred":"agent"}}),
        json!({"privateTools":[{"name":"a-b","description":"A"},{"name":"a_b","description":"B"}]}),
        json!({"privateMcpServers":[{"id":"a-b","transport":"stdio","command":"node"},{"id":"a_b","transport":"stdio","command":"node"}]}),
        json!({"subagents":{"local":[{"name":"main","description":"Bad"}]}}),
        json!({"subagents":{"local":[{"name":"r","description":"Read","skills":["missing"]}]}}),
        json!({"roles":{"other":{}}}),
        json!({"roles":{"main":{"mcp":["no"]}}}),
        json!({"checks":[{"id":"done","appliesTo":["delivery"],"timeoutMs":0}]}),
        json!({"checks":[{"id":"done","appliesTo":["other"]}]}),
    ] {
        rejects(root, &manifest(version), "review.2.0");
    }
}

#[test]
fn expert_limits_apply_at_declaration_boundaries() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let mut data = manifest(json!({}));
    let expert = &mut data["contributes"]["experts"][0];
    for i in 0..14 {
        expert["versions"][format!("v{i}")] = json!({});
    }
    read(root, &data).unwrap();
    data["contributes"]["experts"][0]["versions"]["extra"] = json!({});
    rejects(root, &data, "16 versions");
    data["contributes"]["experts"] = Value::Array(
        (0..17)
            .map(|i| json!({"id":format!("e{i}"), "label":"X", "latest":"1", "versions":{"1":{}}}))
            .collect(),
    );
    rejects(root, &data, "limit of 16");
    for (field, max) in [
        ("privateTools", 32),
        ("privateMcpServers", 8),
        ("checks", 16),
        ("local", 16),
    ] {
        let items = Value::Array(
            (0..=max)
                .map(|i| {
                    let id = format!("item{i}");
                    match field {
                        "privateMcpServers" => {
                            json!({"id":id,"transport":"stdio","command":"node"})
                        }
                        "checks" => json!({"id":id,"appliesTo":["delivery"]}),
                        _ => json!({"name":id,"description":"valid"}),
                    }
                })
                .collect(),
        );
        let mut version = if field == "local" {
            json!({"subagents":{"local":items}})
        } else {
            json!({(field):items})
        };
        rejects(root, &manifest(version.clone()), &format!("limit of {max}"));
        let list = if field == "local" {
            &mut version["subagents"][field]
        } else {
            &mut version[field]
        };
        list.as_array_mut().unwrap().pop();
        read(root, &manifest(version)).unwrap();
    }
}

#[test]
fn experts_check_all_file_kinds_and_bounded_document_contents() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("dir.js")).unwrap();
    fs::write(root.join("bad.md"), [0xff]).unwrap();
    fs::write(root.join("large.md"), vec![b'a'; 256 * 1024 + 1]).unwrap();
    for version in [
        json!({"entry":"dir.js"}),
        json!({"entry":"bad.md"}),
        json!({"entry":"../main.js"}),
        json!({"promptFile":"large.md"}),
        json!({"skills":["bad.md"]}),
        json!({"skills":["missing.md"]}),
        json!({"subagents":{"local":[{"name":"r","description":"Read","promptFile":"..\\outside.md"}]}}),
        json!({"privateMcpServers":[{"id":"s","transport":"stdio","command":"C:\\cmd.exe"}]}),
    ] {
        rejects(root, &manifest(version), "resource");
    }
    let mut data = manifest(json!({}));
    data["contributes"]["experts"][0]["avatar"] = json!("face.svg");
    for svg in [
        "<svg onload='x' />",
        "<svg><script/></svg>",
        "<svg><a href='https://example.test'/></svg>",
    ] {
        fs::write(root.join("face.svg"), svg).unwrap();
        rejects(root, &data, "SVG");
    }
    fs::write(root.join("face.svg"), "<svg><circle r='5'/></svg>").unwrap();
    read(root, &data).unwrap();
}

#[cfg(unix)]
#[test]
fn expert_file_links_cannot_leave_the_package() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    fs::create_dir(&root).unwrap();
    fs::write(dir.path().join("outside.md"), "External").unwrap();
    std::os::unix::fs::symlink(dir.path(), root.join("link")).unwrap();
    rejects(
        &root,
        &manifest(json!({"skills":["link/outside.md"]})),
        "outside the plugin package",
    );
}

#[test]
fn expert_archive_review_uses_wrapped_package_entries_only() {
    let review = |path: &str| {
        let data = manifest(json!({"entry":"main.js","promptFile":path}));
        let raw = serde_json::to_vec(&data).unwrap();
        let zip = make_zip(&[
            ("pkg/manifest.json", &raw),
            ("pkg/main.js", b""),
            ("pkg/prompt.md", b"test"),
        ]);
        let entries = install_preflight::zip_entries(&zip).unwrap();
        let (root, parsed) = install_preflight::zip_manifest(&entries, false).unwrap();
        install_preflight::validate_zip_manifest(&entries, &root, &parsed, false)
    };
    review("prompt.md").unwrap();
    assert!(review("missing.md").is_err());
    assert!(review("../prompt.md").is_err());
}

#[test]
fn expert_http_mcp_requires_a_matching_domain_or_any_host_permission() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let http = |url: &str| {
        manifest(
            json!({"privateMcpServers":[{"id":"r","transport":"http","url":url,"headers":{"Authorization":{"setting":"key"}}}]}),
        )
    };
    let mut wrong_schema = manifest(json!({}));
    wrong_schema["schemaVersion"] = json!(2);
    rejects(root, &wrong_schema, "schemaVersion");
    let mut data = http("https://API.Example.test:8080/rpc");
    rejects(root, &data, "net.domains");
    data["net"] = json!({"domains":["example.test"]});
    rejects(root, &data, "net.domains");
    data["net"] = json!({"domains":["*.Example.test"]});
    read(root, &data).unwrap();
    let mut other = http("https://notexample.test");
    other["net"] = data["net"].clone();
    rejects(root, &other, "net.domains");
    other["permissions"] = json!(["agent.expert", "net.anyHost"]);
    read(root, &other).unwrap();
    for url in [
        "http://metadata.google.internal.",
        "http://169.254.169.254",
        "http://[::ffff:169.254.169.254]",
        "http://[fd00:ec2::254]",
        "http://0xa9fea9fe",
        "https://user@host.test",
        "https://host.test:bogus",
        "https://host.test\\next",
        "file:///tmp",
    ] {
        let mut invalid = http(url);
        invalid["permissions"] = other["permissions"].clone();
        rejects(root, &invalid, "privateMcpServers");
    }
}

#[test]
fn experts_reject_mixed_transports_protected_environment_and_header_breaks() {
    let dir = tempdir().unwrap();
    for server in [
        json!({"id":"s","transport":"stdio","command":"node","env":{"Path":"override"}}),
        json!({"id":"s","transport":"stdio","command":"node","args":["bad\narg"]}),
        json!({"id":"s","transport":"stdio","command":"node","url":"http://localhost"}),
        json!({"id":"s","transport":"http","url":"https://example.test","headers":{"X-Test":"bad\r\n"}}),
        json!({"id":"s","transport":"http","url":"https://example.test","headers":{"X-Test":{"setting":"prototype"}}}),
    ] {
        let mut data = manifest(json!({"privateMcpServers":[server]}));
        data["net"] = json!({"domains":["example.test"]});
        rejects(dir.path(), &data, "privateMcpServers");
    }
}
