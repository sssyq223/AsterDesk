//! Bounded, DB-free file work. Never receives or locks AppState.
use super::{failed, invalid, JsonRpcError};
use crate::transcripts::{self, observation::Observation};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const MAX_REVISION_BYTES: u64 = 256 * 1024 * 1024;

/// Cancelling/dropping the RPC future does not abort spawn_blocking. The
/// worker retains its admission permit and checks this flag on every buffer.
pub(super) struct CancelOnDrop(pub(super) Arc<AtomicBool>);
impl Default for CancelOnDrop {
    fn default() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }
}
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}
struct HashedReader<'a> {
    file: File,
    hash: Sha256,
    remaining: u64,
    cancelled: &'a AtomicBool,
    observation: &'a Observation,
}
impl Read for HashedReader<'_> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if self.cancelled.load(Ordering::Acquire) || self.observation.changed() {
            return Err(io::Error::other("context scan superseded"));
        }
        let n = self.file.read(output)?;
        self.remaining = self
            .remaining
            .checked_sub(n as u64)
            .ok_or_else(|| io::Error::other("context history exceeds scan budget"))?;
        self.hash.update(&output[..n]);
        Ok(n)
    }
}

// Ignored fields (including blocks and checkpoint payloads) are streamed, not
// materialized. Only 32 physical offsets are retained, regardless of history.
#[derive(Deserialize)]
struct Metadata {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    id: String,
}
pub(super) struct Snapshot {
    pub(super) history: String,
    pub(super) prefix: String,
    pub(super) page: Option<Value>,
}

pub(super) fn scan(
    path: &Path,
    page: bool,
    before: Option<&str>,
    cancelled: &AtomicBool,
    observation: &Observation,
) -> Result<Snapshot, JsonRpcError> {
    let file = File::open(path).map_err(failed)?;
    if file.metadata().map_err(failed)?.len() > MAX_REVISION_BYTES {
        return Err(invalid());
    }
    let source = HashedReader {
        file,
        hash: Sha256::new(),
        remaining: MAX_REVISION_BYTES,
        cancelled,
        observation,
    };
    let mut reader = BufReader::with_capacity(256 * 1024, source);
    // Reuse bounded storage across records instead of allocating per line.
    let mut record_bytes = Vec::new();
    let mut offsets = VecDeque::with_capacity(32);
    let mut selected = None;
    let mut count = 0usize;
    let mut compactions = 0usize;
    let mut latest = String::new();
    let mut position = 0u64;
    loop {
        let start = position;
        let Some((record, bytes)) = next_metadata(&mut reader, path, start, &mut record_bytes)?
        else {
            break;
        };
        position += bytes;
        if record.kind == "compaction" {
            compactions += 1;
            latest = record.id;
        } else if page && record.kind == "message" {
            if before == Some(record.id.as_str()) {
                selected = Some((offsets.clone(), count > 32));
            }
            if offsets.len() == 32 {
                offsets.pop_front();
            }
            offsets.push_back(start);
            count += 1;
        }
    }
    let source = reader.into_inner();
    let history = hex::encode(source.hash.finalize());
    // Keep the file handle/registry free: native mutation must not fail or wait
    // on a large scan. The observer fences the eventual response/SQL commit.
    drop(source.file);
    #[cfg(test)]
    super::scan_pause::checkpoint(path);
    if cancelled.load(Ordering::Acquire) || observation.changed() {
        return Err(invalid());
    }
    let page = if page {
        let (offsets, more) = if before.is_some() {
            selected.ok_or_else(invalid)?
        } else {
            (offsets, count > 32)
        };
        Some(read_page(path, offsets, more, cancelled, observation)?)
    } else {
        None
    };
    Ok(Snapshot {
        history,
        prefix: format!("{compactions}:{latest}:"),
        page,
    })
}

// Parse ordinary records from a bounded slice: serde's Read adapter visits
// every payload byte individually, even for ignored fields. Oversized records
// retain the streaming fallback rather than allocating an entire history/line.
fn next_metadata(
    reader: &mut BufReader<HashedReader<'_>>,
    path: &Path,
    start: u64,
    bytes: &mut Vec<u8>,
) -> Result<Option<(Metadata, u64)>, JsonRpcError> {
    const BUFFER_LIMIT: usize = 1024 * 1024;
    bytes.clear();
    let mut length = 0u64;
    let mut oversized = false;
    let mut non_whitespace = false;
    // std's buffered read_until uses an optimized delimiter search. Limit
    // each read so an oversized record cannot grow the allocation unboundedly.
    let terminated = loop {
        if oversized {
            bytes.clear();
        }
        let limit = if oversized {
            32 * 1024
        } else {
            BUFFER_LIMIT + 1
        };
        let used = reader
            .by_ref()
            .take(limit as u64)
            .read_until(b'\n', bytes)
            .map_err(failed)?;
        if used == 0 {
            if length == 0 {
                return Ok(None);
            }
            break false;
        }
        non_whitespace |= bytes.iter().any(|byte| !byte.is_ascii_whitespace());
        length += used as u64;
        let terminated = bytes.last() == Some(&b'\n');
        oversized |= bytes.len() > BUFFER_LIMIT;
        if terminated {
            break true;
        }
    };
    if !non_whitespace {
        return Ok(Some((
            Metadata {
                kind: String::new(),
                id: String::new(),
            },
            length,
        )));
    }
    let parsed = if oversized {
        let mut file = File::open(path).map_err(failed)?;
        file.seek(SeekFrom::Start(start)).map_err(failed)?;
        let checked = HashedReader {
            file,
            hash: Sha256::new(),
            remaining: MAX_REVISION_BYTES,
            cancelled: reader.get_ref().cancelled,
            observation: reader.get_ref().observation,
        };
        serde_json::from_reader(BufReader::new(checked).take(length))
    } else {
        serde_json::from_slice(bytes)
    };
    match parsed {
        Ok(metadata) => Ok(Some((metadata, length))),
        // Match canonical readers' crash-torn final-record behavior.
        Err(error) if !terminated && error.is_eof() => Ok(None),
        Err(error) => Err(failed(error)),
    }
}

fn read_page(
    path: &Path,
    offsets: VecDeque<u64>,
    more: bool,
    cancelled: &AtomicBool,
    observation: &Observation,
) -> Result<Value, JsonRpcError> {
    let mut reader = BufReader::new(File::open(path).map_err(failed)?);
    let mut messages = Vec::with_capacity(offsets.len());
    for offset in offsets {
        if cancelled.load(Ordering::Acquire) || observation.changed() {
            return Err(invalid());
        }
        reader.seek(SeekFrom::Start(offset)).map_err(failed)?;
        // StreamDeserializer offsets precede the next value's whitespace.
        loop {
            let bytes = reader.fill_buf().map_err(failed)?;
            let skip = bytes.iter().take_while(|b| b.is_ascii_whitespace()).count();
            if skip == 0 {
                break;
            }
            reader.consume(skip);
        }
        let mut line = String::new();
        let n = reader
            .by_ref()
            .take(1024 * 1024 + 1)
            .read_line(&mut line)
            .map_err(failed)?;
        if n > 1024 * 1024 {
            return Err(invalid());
        }
        let record: transcripts::MessageRecord = serde_json::from_str(&line).map_err(failed)?;
        let text: String = record
            .blocks
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .flat_map(str::chars)
            .take(8192)
            .collect();
        messages.push(json!({"id":record.id,"role":record.role,"text":text}));
    }
    Ok(json!({"messages":messages,"hasMoreBefore":more}))
}

#[cfg(test)]
mod bounded_metadata_tests {
    use super::*;
    #[test]
    fn reused_record_storage_preserves_mixed_record_boundaries() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.jsonl");
        let mut body = String::new();
        for (index, size) in [64, 2 * 1024 * 1024, 1, 300 * 1024, 0]
            .into_iter()
            .enumerate()
        {
            body.push_str(&format!(
                "{}\n \n",
                json!({"type":"compaction","id":format!("cp{index}"),"ignored":"x".repeat(size)})
            ));
        }
        std::fs::write(&path, &body).unwrap();
        let observer = Observation::begin(&path);
        let snapshot = scan(&path, false, None, &AtomicBool::new(false), &observer).unwrap();
        assert_eq!(
            snapshot.history,
            hex::encode(Sha256::digest(body.as_bytes()))
        );
        assert_eq!(snapshot.prefix, "5:cp4:");
        assert!(observer.commit(|| ()).is_some());
    }
    #[test]
    fn bounded_and_oversized_records_preserve_full_hash_and_torn_tail() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.jsonl");
        for size in [64, 2 * 1024 * 1024] {
            let body = format!(
                " \n{}\n{}\n{{\"type\":\"message\",\"id\":\"torn",
                json!({"type":"message","id":"m1","ignored":"x".repeat(size)}),
                json!({"type":"compaction","id":"cp1","ignored":"y".repeat(size)})
            );
            std::fs::write(&path, &body).unwrap();
            let observer = Observation::begin(&path);
            let snapshot = scan(&path, false, None, &AtomicBool::new(false), &observer).unwrap();
            assert_eq!(
                snapshot.history,
                hex::encode(Sha256::digest(body.as_bytes()))
            );
            assert_eq!(snapshot.prefix, "1:cp1:");
            assert!(observer.commit(|| ()).is_some());
        }
    }
}
