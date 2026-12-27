//! Validation only: private servers are not public MCP contributions.
use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr};

use anyhow::{anyhow, bail, Result};
use serde_json::Value;

use super::super::{is_setting_key, validate_mcp_url};
use super::{object, optional_list, reserved, text, Asset, Object, Package, PluginManifest};

pub(super) fn validate(
    pkg: &mut Package<'_>,
    net: &mut Network<'_>,
    server: &Object,
) -> Result<()> {
    if server.contains_key("label") {
        text(server, "label")?;
    }
    match text(server, "transport")? {
        "stdio" => {
            if server.contains_key("url") || server.contains_key("headers") {
                bail!("stdio must not set url or headers");
            }
            let command = text(server, "command")?;
            if command.contains(['/', '\\']) {
                pkg.check(command, Asset::Command)?;
            } else if matches!(command, "." | "..")
                || !command
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
            {
                bail!("invalid executable name");
            }
            for arg in optional_list(server, "args")? {
                if !arg
                    .as_str()
                    .is_some_and(|s| !s.contains(['\0', '\r', '\n']))
                {
                    bail!("invalid stdio argument");
                }
            }
            validate_values(server, "env")
        }
        "http" => {
            if ["command", "args", "env"]
                .iter()
                .any(|k| server.contains_key(*k))
            {
                bail!("http must not set command, args or env");
            }
            net.check(text(server, "id")?, text(server, "url")?)?;
            validate_values(server, "headers")
        }
        _ => bail!("transport must be stdio or http"),
    }
}

fn valid_key(key: &str, header: bool) -> bool {
    if key.is_empty() || key.len() > 128 || reserved(key) {
        return false;
    }
    let first = key.as_bytes()[0];
    if header {
        return first.is_ascii_alphanumeric()
            && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-');
    }
    (first.is_ascii_alphabetic() || first == b'_')
        && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && !matches!(
            key.to_ascii_uppercase().as_str(),
            "LD_PRELOAD"
                | "LD_LIBRARY_PATH"
                | "DYLD_INSERT_LIBRARIES"
                | "DYLD_LIBRARY_PATH"
                | "NODE_OPTIONS"
                | "BASH_ENV"
                | "ENV"
                | "PYTHONSTARTUP"
                | "PATH"
                | "PATHEXT"
                | "COMSPEC"
                | "SYSTEMROOT"
                | "PI_PLUGIN_ID"
        )
}

fn validate_values(server: &Object, field: &str) -> Result<()> {
    let Some(raw) = server.get(field) else {
        return Ok(());
    };
    let header = field == "headers";
    for (key, value) in object(raw, field)? {
        if !valid_key(key, header) {
            bail!("invalid or protected {field} key");
        }
        match value {
            Value::String(s) if !(s.contains('\0') || header && s.contains(['\r', '\n'])) => (),
            Value::Object(map)
                if map.len() == 1
                    && map
                        .get("setting")
                        .and_then(Value::as_str)
                        .is_some_and(|s| is_setting_key(s) && !reserved(s)) =>
            {
                ()
            }
            _ => bail!("invalid {field} value or setting reference"),
        }
    }
    Ok(())
}

/// Parse the allowlist at most once, and only for private HTTP MCP. Manifests
/// with unrelated contributions retain their existing net validation semantics.
pub(super) struct Network<'a> {
    manifest: &'a PluginManifest,
    domains: Option<HashSet<String>>,
}

impl<'a> Network<'a> {
    pub(super) fn new(manifest: &'a PluginManifest) -> Self {
        Self {
            manifest,
            domains: None,
        }
    }

    fn check(&mut self, id: &str, url: &str) -> Result<()> {
        if url.contains('\\') || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
            bail!("invalid MCP URL");
        }
        let authority = validate_mcp_url(id, url)?;
        let host = endpoint_host(&authority)?;
        if self.domains.is_none() {
            let mut domains = HashSet::new();
            if let Some(net) = &self.manifest.net {
                for entry in optional_list(object(net, "net")?, "domains")? {
                    let value = entry
                        .as_str()
                        .ok_or_else(|| anyhow!("invalid net.domains entry"))?
                        .trim()
                        .to_ascii_lowercase();
                    if !hostname(value.strip_prefix("*.").unwrap_or(&value)) {
                        bail!("invalid net.domains entry");
                    }
                    domains.insert(value);
                }
            }
            self.domains = Some(domains);
        }
        if self
            .domains
            .as_ref()
            .is_some_and(|domains| allowed(host, domains))
        {
            return Ok(());
        }
        if self.manifest.permissions.iter().any(|p| p == "net.anyHost") && !metadata_host(host) {
            return Ok(());
        }
        bail!("private MCP host requires net.domains or net.anyHost (excluding metadata hosts)")
    }
}

fn allowed(host: &str, domains: &HashSet<String>) -> bool {
    if domains.contains(host) {
        return true;
    }
    // SDK wildcard patterns cover the suffix itself and whole subdomains.
    let mut suffix = host;
    loop {
        if domains.contains(&format!("*.{suffix}")) {
            return true;
        }
        let Some((_, rest)) = suffix.split_once('.') else {
            return false;
        };
        suffix = rest;
    }
}

fn hostname(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

/// Admit only unambiguous ASCII hosts. In particular, URL parsers can rewrite
/// shortened, octal, hexadecimal or integer IPv4 spellings before connecting.
fn endpoint_host(authority: &str) -> Result<&str> {
    let (host, port) = if let Some(v6) = authority.strip_prefix('[') {
        let (host, tail) = v6
            .split_once(']')
            .ok_or_else(|| anyhow!("invalid IPv6 host"))?;
        host.parse::<Ipv6Addr>()
            .map_err(|_| anyhow!("invalid IPv6 host"))?;
        (host, tail)
    } else {
        let (raw, port) = authority.split_at(authority.find(':').unwrap_or(authority.len()));
        let host = raw.strip_suffix('.').unwrap_or(raw);
        let last = host.rsplit('.').next().unwrap_or_default();
        let numeric = last.bytes().all(|c| c.is_ascii_digit())
            || last
                .strip_prefix("0x")
                .is_some_and(|hex| hex.bytes().all(|c| c.is_ascii_hexdigit()));
        if !hostname(host) || (numeric && host.parse::<Ipv4Addr>().is_err()) {
            bail!("invalid MCP hostname");
        }
        (host, port)
    };
    if !port.is_empty()
        && !port
            .strip_prefix(':')
            .is_some_and(|s| s.bytes().all(|c| c.is_ascii_digit()) && s.parse::<u16>().is_ok())
    {
        bail!("invalid MCP port");
    }
    Ok(host)
}

fn metadata_host(host: &str) -> bool {
    if matches!(
        host,
        "metadata.google.internal" | "metadata" | "instance-data"
    ) {
        return true;
    }
    let ipv4 = if let Ok(addr) = host.parse::<Ipv6Addr>() {
        if addr == Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254) {
            return true;
        }
        addr.to_ipv4()
    } else {
        host.parse::<Ipv4Addr>().ok()
    };
    ipv4.is_some_and(|ip| ip.is_link_local() || ip.octets() == [100, 100, 100, 200])
}
