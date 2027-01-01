//! Per-session transcript files (D119).
//!
//! Message content lives on disk, one JSONL file per session, mirroring the
//! codex/claude-code layout; SQLite keeps only index rows (spec 04 §4.7).
//!
//! ```text
//! <data_dir>/sessions/<session_id>.jsonl            live transcript
//! <data_dir>/sessions/<session_id>.revisions.jsonl  regenerate branches
//! <data_dir>/sessions/<session_id>.inflight.json    streaming reply checkpoint
//! ```
//!
//! The transcript starts with a `{"type":"session",...}` header line followed
//! by one `{"type":"message",...}` line per message; `seq` is implied by line
//! order. The revisions file is append-only — one `{"type":"revision",...}`
//! line per archived branch; the active flag lives in the DB index only.
//! Readers skip unknown line types and a torn trailing line, so new line
//! kinds need no migration and a crash mid-append cannot poison the file.
//!
//! Unlike scratch dirs these files are user data: they are removed only with
//! their session, never by an age or orphan sweep.

pub(crate) mod observation;

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Bumped when the line format changes shape incompatibly.
pub const TRANSCRIPT_SCHEMA: i64 = 1;

/// One persisted message: the canonical block array plus promoted fields,
/// not the flat UiMessage projection (spec 04 §1 "lossless transcripts").
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRecord {
    pub id: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    /// Canonical block array (text / thinking / tool_call / attachment, open set).
    pub blocks: Value,
    /// usage / modelId / providerId / status / error / revision metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
    /// RFC3339; storage keeps the wire spelling so files stay human-readable.
    pub created_at: String,
}

/// Durable model-context checkpoint. The visible message transcript remains
/// untouched; this record only changes the context reconstructed for a model.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionRecord {
    pub id: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_kept_message_id: Option<String>,
    pub through_message_id: String,
    pub tokens_before: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retained_tail: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    pub created_at: String,
}

// Only display metadata is indexed. Serde skips unknown payload fields rather
// than allocating retainedTail / retainedUserMessages into Value trees.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactionPreview {
    id: String,
    summary: String,
    first_kept_message_id: Option<String>,
    through_message_id: String,
    tokens_before: i64,
    provider_id: Option<String>,
    model_id: Option<String>,
    created_at: String,
    #[serde(default, deserialize_with = "read_compaction_display_details")]
    details: Option<Value>,
}

fn read_compaction_display_details<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Value>, D::Error> {
    struct DisplayDetails;
    impl<'de> serde::de::Visitor<'de> for DisplayDetails {
        type Value = Option<Value>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("opaque checkpoint details")
        }
        fn visit_map<M: serde::de::MapAccess<'de>>(
            self,
            mut map: M,
        ) -> std::result::Result<Self::Value, M::Error> {
            let mut fields = serde_json::Map::new();
            while let Some(key) = map.next_key::<String>()? {
                if matches!(
                    key.as_str(),
                    "generation" | "strategy" | "fallback" | "presentation" | "manual"
                ) {
                    fields.insert(key, map.next_value::<Value>()?);
                } else {
                    map.next_value::<serde::de::IgnoredAny>()?;
                }
            }
            Ok(Some(Value::Object(fields)))
        }
        fn visit_seq<S: serde::de::SeqAccess<'de>>(
            self,
            mut seq: S,
        ) -> std::result::Result<Self::Value, S::Error> {
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
            Ok(None)
        }
        fn visit_unit<E: serde::de::Error>(self) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_bool<E: serde::de::Error>(self, _: bool) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_i64<E: serde::de::Error>(self, _: i64) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_u64<E: serde::de::Error>(self, _: u64) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_f64<E: serde::de::Error>(self, _: f64) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_str<E: serde::de::Error>(self, _: &str) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
    }
    deserializer.deserialize_any(DisplayDetails)
}

impl From<CompactionPreview> for CompactionRecord {
    fn from(value: CompactionPreview) -> Self {
        Self {
            id: value.id,
            summary: value.summary,
            first_kept_message_id: value.first_kept_message_id,
            through_message_id: value.through_message_id,
            tokens_before: value.tokens_before,
            provider_id: value.provider_id,
            model_id: value.model_id,
            created_at: value.created_at,
            details: value.details,
            retained_tail: None,
            usage: None,
        }
    }
}

/// One archived regenerate branch rooted at a user turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionRecord {
    pub root_user_id: String,
    pub revision_index: i64,
    pub created_at: String,
    pub messages: Vec<MessageRecord>,
    /// message id -> owning turn id, for the branch messages that had one.
    /// The turn lives only in the SQLite index row, which a revision switch
    /// deletes; carrying it here lets the switch back restore attribution.
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub turns: std::collections::HashMap<String, String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionHeader {
    schema: i64,
    session_id: String,
    created_at: String,
}

/// The portions of one transcript read that callers commonly need together.
/// Keeping this as one pass matters for long sessions: the old session loader
/// read the same JSONL file once for messages and once for compactions.
#[derive(Debug, Default)]
pub struct TranscriptRead {
    pub messages: Vec<MessageRecord>,
    pub compactions: Vec<CompactionRecord>,
}

mod turn_metrics;
mod usage;
use turn_metrics::RowMetric;
pub(crate) use turn_metrics::ToolAction;
pub use usage::MessageUsage;

/// Physical layout of one transcript file: the byte offset of every message and
/// compaction line, plus the file length it was built from.
///
/// A window read seeks straight to its first selected line instead of parsing
/// every earlier line, so opening a long session costs the window rather than
/// the whole history. `file_len` is the validity token: the transcript is
/// append-only between atomic rewrites, so a longer file is scanned
/// incrementally while a shorter or replaced file invalidates the layout.
#[derive(Debug, Default, Clone)]
pub struct TranscriptLayout {
    /// Byte offset of each message line, in file order.
    pub message_offsets: Vec<u64>,
    metrics: Arc<Vec<RowMetric>>,
    /// Last valid message for each ID, in physical coordinates. No bodies are
    /// retained. None denotes a legacy offset-only layout, not an empty index.
    /// Sharing avoids copying all IDs when the session layout cache is cloned.
    message_positions: Option<Arc<HashMap<String, usize>>>,
    /// Last physical user record carrying regenerate metadata.
    pub last_revision_user: Option<usize>,
    /// Every physical user record carrying regenerate metadata, oldest first.
    /// A byte-range delete needs the previous entry when the newest one is the
    /// record being removed.
    revision_users: Vec<usize>,
    incomplete_line: bool,
    page_only: bool,
    /// Top-level non-steering user requests, in physical message coordinates.
    /// Bodies are not retained by this index.
    pub request_boundaries: Vec<(usize, String)>,
    /// Byte offset of each compaction line, in file order.
    pub compaction_offsets: Vec<u64>,
    /// Valid lightweight display records; no retained-tail or retained-user payloads.
    compaction_previews: Vec<(u64, CompactionRecord)>,
    /// Byte length of the file prefix this layout describes.
    pub file_len: u64,
}

impl TranscriptLayout {
    pub(crate) fn latest_compaction_id(&self) -> Option<&str> {
        self.compaction_previews
            .last()
            .map(|(_, cp)| cp.id.as_str())
    }

    /// Physical message-line count. Every window offset in this module is
    /// expressed in this coordinate space, not in deduplicated positions.
    pub fn message_count(&self) -> usize {
        self.message_offsets.len()
    }

    pub fn has_unique_complete_positions(&self) -> bool {
        !self.incomplete_line
            && self
                .message_positions
                .as_ref()
                .is_some_and(|ids| ids.len() == self.message_count())
    }

    /// A checkpoint ends at the next indexed record, including when several
    /// checkpoints are appended without an intervening message.
    fn checkpoint_source_bytes(&self, offset: u64) -> u64 {
        let next = |offsets: &[u64]| {
            offsets
                .get(offsets.partition_point(|&position| position <= offset))
                .copied()
                .unwrap_or(self.file_len)
        };
        next(&self.message_offsets)
            .min(next(&self.compaction_offsets))
            .saturating_sub(offset)
    }

    /// Context reads seek past all checkpoint lines. The selected checkpoint
    /// has its own charge, independent of where the request starts.
    fn context_message_bytes(&self, start: usize) -> u64 {
        let Some(&first) = self.message_offsets.get(start) else {
            return 0;
        };
        let from = self
            .compaction_offsets
            .partition_point(|&offset| offset < first);
        self.compaction_offsets[from..]
            .iter()
            .fold(self.file_len.saturating_sub(first), |bytes, &offset| {
                bytes.saturating_sub(self.checkpoint_source_bytes(offset))
            })
    }

    /// Source span for physical message lines, without reading their bodies.
    /// Intervening/trailing checkpoint lines are conservatively included.
    pub fn message_source_bytes(&self, start: usize, end: usize) -> u64 {
        let end = end.min(self.message_count());
        if start >= end {
            return 0;
        }
        let end_offset = self
            .message_offsets
            .get(end)
            .copied()
            .unwrap_or(self.file_len);
        end_offset.saturating_sub(self.message_offsets[start])
    }
}

/// Resolve a stable ID from the derived layout, with no transcript I/O on a
/// warm indexed read. Legacy offset-only layouts use the same latest-valid rule.
pub fn find_message_position(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_id: &str,
) -> Result<Option<usize>> {
    let path = transcript_path(data_dir, session_id)?;
    if let Some(positions) = &layout.message_positions {
        return Ok(positions.get(message_id).copied());
    }
    let mut reader = BufReader::new(File::open(path)?);
    let mut line = String::new();
    for (position, offset) in layout.message_offsets.iter().enumerate().rev() {
        reader.seek(SeekFrom::Start(*offset))?;
        line.clear();
        reader.read_line(&mut line)?;
        #[cfg(test)]
        record_layout_read(line.len());
        if sniff_line_kind(&line) == Some("message")
            && serde_json::from_str::<MessageRecord>(&line)
                .is_ok_and(|record| record.id == message_id)
        {
            return Ok(Some(position));
        }
    }
    Ok(None)
}

/// Read the owning tool row for a nested message, even outside its page.
/// Inspect only call identities while scanning; materialize just the parent.
pub fn read_tool_call(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    call_id: &str,
) -> Result<Option<MessageRecord>> {
    #[derive(Deserialize)]
    struct CallIdentity {
        #[serde(rename = "callId")]
        call_id: Option<String>,
    }
    #[derive(Deserialize)]
    struct ToolIdentity {
        role: String,
        blocks: Vec<CallIdentity>,
    }
    let mut reader = BufReader::new(File::open(transcript_path(data_dir, session_id)?)?);
    let mut line = String::new();
    for offset in layout.message_offsets.iter().rev() {
        reader.seek(SeekFrom::Start(*offset))?;
        line.clear();
        reader.read_line(&mut line)?;
        if serde_json::from_str::<ToolIdentity>(&line).is_ok_and(|identity| {
            identity.role == "tool"
                && identity
                    .blocks
                    .iter()
                    .any(|block| block.call_id.as_deref() == Some(call_id))
        }) {
            return Ok(Some(serde_json::from_str(&line)?));
        }
    }
    Ok(None)
}

/// Sequential single-line reader for one bounded page.
///
/// A strict history page decides row by row, newest first, how much of the
/// serialized response budget is left. Opening the transcript once and seeking
/// to the physical offsets it actually reaches keeps that decision bounded by
/// the decoded rows instead of the whole window or the containing turn.
pub struct MessageLineReader {
    reader: BufReader<File>,
    line: String,
}

impl MessageLineReader {
    /// `None` when the session has no transcript file yet.
    pub fn open(data_dir: &Path, session_id: &str) -> Result<Option<Self>> {
        let path = transcript_path(data_dir, session_id)?;
        match File::open(&path) {
            Ok(file) => Ok(Some(Self {
                reader: BufReader::new(file),
                line: String::new(),
            })),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
        }
    }

    /// Decode the message line at one physical position. An invalid line is
    /// skipped like a full read does, so a torn append cannot fail the page.
    pub fn message_at(
        &mut self,
        layout: &TranscriptLayout,
        position: usize,
    ) -> Result<Option<MessageRecord>> {
        let Some(offset) = layout.message_offsets.get(position).copied() else {
            return Ok(None);
        };
        self.reader.seek(SeekFrom::Start(offset))?;
        self.line.clear();
        if self.reader.read_line(&mut self.line)? == 0 {
            return Ok(None);
        }
        #[cfg(test)]
        record_layout_read(self.line.len());
        match serde_json::from_str(self.line.trim()) {
            Ok(record) => Ok(Some(record)),
            Err(error) => {
                tracing::warn!(%error, position, "skipping invalid message line");
                Ok(None)
            }
        }
    }
}

/// Classify a JSONL line by reading its top-level `type` value.
///
/// Deserializing a `LineTag` makes serde walk the entire line -- including a
/// multi-megabyte tool payload -- to read one short string, which dominates the
/// cost of scanning a long transcript. This finds the discriminator directly.
///
/// The scan is depth-aware on purpose. Tool results and checkpoint details are
/// open-ended JSON and can nest an object whose own key is `type` with a value
/// that happens to name a line kind, so matching the first `"type":"` in the
/// line would misclassify it. Only a key at the top level of the object counts.
///
/// Lines written before the discriminator moved to the front carry it after
/// their payload; those are found by the same scan, just later in the line. A
/// line in the current format is decided from its first key.
fn sniff_line_kind(line: &str) -> Option<&'static str> {
    let bytes = line.as_bytes();
    let mut index = 0usize;
    // Enter the object.
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'{' {
        return None;
    }
    index += 1;
    let mut depth = 1usize;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                let (text, next) = scan_json_string(bytes, index)?;
                index = next;
                // A key at the top level is followed by ':'; anything else was a
                // value and needs no further attention.
                if depth != 1 || text != b"type" {
                    continue;
                }
                while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                    index += 1;
                }
                if index >= bytes.len() || bytes[index] != b':' {
                    continue;
                }
                index += 1;
                while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                    index += 1;
                }
                if index >= bytes.len() || bytes[index] != b'"' {
                    return None;
                }
                let (value, _) = scan_json_string(bytes, index)?;
                return match value {
                    b"message" => Some("message"),
                    b"compaction" => Some("compaction"),
                    b"session" => Some("session"),
                    b"revision" => Some("revision"),
                    _ => None,
                };
            }
            b'{' | b'[' => {
                depth += 1;
                index += 1;
            }
            b'}' | b']' => {
                depth -= 1;
                index += 1;
                if depth == 0 {
                    return None;
                }
            }
            _ => index += 1,
        }
    }
    None
}

/// Read one JSON string starting at the opening quote in `bytes[start]`.
///
/// Returns the raw (still-escaped) contents and the index just past the closing
/// quote. Escapes only need to be stepped over, never decoded: the keys and
/// values this scanner compares against contain no escapable characters.
fn scan_json_string(bytes: &[u8], start: usize) -> Option<(&[u8], usize)> {
    let mut index = start + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'"' => return Some((&bytes[start + 1..index], index + 1)),
            _ => index += 1,
        }
    }
    None
}

/// Extend `base` with any lines appended after `base.file_len`.
///
/// A transcript only grows between atomic rewrites, so the common case after a
/// new message is a short tail scan. A file that shrank or was replaced by a
/// rewrite of a different length is rescanned from the start, because offsets
/// recorded against the previous contents cannot be trusted.
#[cfg(test)]
pub fn refresh_layout(
    data_dir: &Path,
    session_id: &str,
    base: TranscriptLayout,
) -> Result<TranscriptLayout> {
    refresh_layout_for_read(data_dir, session_id, base, true)
}

/// A first display page only needs physical offsets and request boundaries.
/// Exact reads build the validated ID index on demand. Already indexed files
/// keep their complete index, including when a new message has been appended.
pub fn refresh_layout_for_read(
    data_dir: &Path,
    session_id: &str,
    base: TranscriptLayout,
    index_ids: bool,
) -> Result<TranscriptLayout> {
    let path = transcript_path(data_dir, session_id)?;
    let len = match fs::metadata(&path) {
        Ok(meta) => meta.len(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TranscriptLayout::default())
        }
        Err(e) => return Err(e).with_context(|| format!("stat {}", path.display())),
    };
    let base = if index_ids && base.page_only {
        TranscriptLayout::default()
    } else {
        base
    };
    if len == base.file_len {
        return Ok(base);
    }
    let mut base = if len < base.file_len {
        TranscriptLayout::default()
    } else {
        base
    };
    if base.file_len == 0 {
        // Small transcripts are cheaper to index once for both display and exact reads.
        base.page_only = !index_ids && len >= 32 * 1024 * 1024;
    }
    // The first open of a large history must validate every record. Split only
    // cold scans: tail refreshes already have a complete prefix to extend.
    const CHUNK_BYTES: u64 = 32 * 1024 * 1024;
    let chunks = (len / CHUNK_BYTES).min(8) as usize;
    if base.file_len == 0 && base.message_offsets.is_empty() && chunks >= 2 {
        let workers = chunks.min(std::thread::available_parallelism().map_or(1, |n| n.get()));
        if workers > 1 {
            return scan_layout_parallel(&path, len, workers, base.page_only);
        }
    }
    scan_layout(&path, base, u64::MAX)
}

fn scan_layout_parallel(
    path: &Path,
    len: u64,
    workers: usize,
    page_only: bool,
) -> Result<TranscriptLayout> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut starts = vec![0];
    for part in 1..workers {
        let split = len / workers as u64 * part as u64;
        if split > *starts.last().unwrap() {
            reader.seek(SeekFrom::Start(split - 1))?;
            let aligned = split - 1 + reader.skip_until(b'\n')? as u64;
            if aligned < len {
                starts.push(aligned);
            }
        }
    }
    let parts = std::thread::scope(|scope| {
        let mut jobs = Vec::new();
        for (i, &start) in starts.iter().enumerate() {
            let end = starts.get(i + 1).copied().unwrap_or(u64::MAX);
            jobs.push(scope.spawn(move || {
                scan_layout(
                    path,
                    TranscriptLayout {
                        file_len: start,
                        page_only,
                        message_positions: (!page_only).then(|| Arc::new(HashMap::new())),
                        ..Default::default()
                    },
                    end,
                )
            }));
        }
        jobs.into_iter()
            .map(|job| {
                job.join()
                    .map_err(|_| anyhow!("transcript scan worker failed"))?
            })
            .collect::<Result<Vec<_>>>()
    })?;
    let mut result = TranscriptLayout::default();
    let mut positions = HashMap::new();
    let mut request_ids = std::collections::HashSet::new();
    // Physical coordinates are relative to each worker. Merge in file order so
    // duplicate IDs keep the last valid record and requests keep the first.
    for part in parts {
        let base = result.message_count();
        result.message_offsets.extend(part.message_offsets);
        Arc::make_mut(&mut result.metrics).extend(Arc::unwrap_or_clone(part.metrics));
        if let Some(ids) = part.message_positions {
            positions.extend(
                Arc::unwrap_or_clone(ids)
                    .into_iter()
                    .map(|(id, i)| (id, base + i)),
            );
        }
        result
            .revision_users
            .extend(part.revision_users.into_iter().map(|i| base + i));
        for (i, id) in part.request_boundaries {
            if request_ids.insert(id.clone()) {
                result.request_boundaries.push((base + i, id));
            }
        }
        result.compaction_offsets.extend(part.compaction_offsets);
        result.compaction_previews.extend(part.compaction_previews);
        result.file_len = part.file_len;
        result.incomplete_line = part.incomplete_line;
    }
    result.page_only = page_only;
    result.message_positions = (!page_only).then(|| Arc::new(positions));
    result.last_revision_user = result.revision_users.last().copied();
    Ok(result)
}

// Canonical sorted records end in a top-level role and optional tool name.
// These exact suffixes cannot occur inside a JSON string (quotes are escaped)
// or a nested object (another closing delimiter would follow). A differently
// ordered import takes the ordinary metadata parser below.
fn ends_in_non_request_role(line: &str) -> bool {
    let Some(object) = line.trim_end().strip_suffix('}') else {
        return false;
    };
    let fields = match object.rsplit_once(',') {
        Some((before, last))
            if last
                .strip_prefix(r#""toolName":""#)
                .and_then(|name| name.strip_suffix('"'))
                .is_some_and(|name| !name.contains('"')) =>
        {
            before
        }
        _ => object,
    };
    fields.ends_with(r#","role":"tool""#)
        || fields.ends_with(r#","role":"assistant""#)
        || fields.ends_with(r#","role":"system""#)
}

/// Scan whole lines starting at `layout.file_len` up to an aligned chunk end.
fn scan_layout(path: &Path, mut layout: TranscriptLayout, end: u64) -> Result<TranscriptLayout> {
    if !layout.page_only && layout.file_len == 0 && layout.message_offsets.is_empty() {
        layout.message_positions = Some(Arc::new(HashMap::new()));
    }
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct BoundaryMeta {
        #[serde(default)]
        steering: bool,
        parent_tool_call_id: Option<String>,
    }
    #[derive(Deserialize)]
    struct Boundary {
        id: String,
        role: String,
        meta: Option<BoundaryMeta>,
    }
    let mut request_ids: std::collections::HashSet<String> = layout
        .request_boundaries
        .iter()
        .map(|(_, id)| id.clone())
        .collect();
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TranscriptLayout::default())
        }
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    layout.incomplete_line = false;
    let mut offset = layout.file_len;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .with_context(|| format!("seek {}", path.display()))?;
    }
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut line = String::new();
    while offset < end {
        line.clear();
        let read = reader.read_line(&mut line)?;
        #[cfg(test)]
        record_layout_read(read);
        if read == 0 {
            break;
        }
        // A torn trailing line (crash mid-append) has no newline yet. Keeping it
        // out of both the offsets and `file_len` lets a later refresh pick it up
        // once the writer completes it.
        if !line.ends_with('\n') {
            // A complete JSON record without its newline can still be read by the
            // full archive reader. Do not rule out a revision on this prefix.
            layout.incomplete_line = true;
            break;
        }
        match sniff_line_kind(line.trim_end()) {
            Some("message") => {
                let mut possible_request = !layout.page_only || !ends_in_non_request_role(&line);
                if let Some(positions) = &mut layout.message_positions {
                    // Match the canonical reader's validity exactly. The decoded
                    // record is dropped immediately; only its ID is retained.
                    if let Ok(record) = serde_json::from_str::<MessageRecord>(&line) {
                        Arc::make_mut(&mut layout.metrics).push(RowMetric::from_record(&record));
                        possible_request = record.role == "user";
                        if possible_request
                            && record
                                .meta
                                .as_ref()
                                .and_then(|meta| meta.get("revisionCount"))
                                .and_then(Value::as_i64)
                                .is_some()
                        {
                            layout.revision_users.push(layout.message_offsets.len());
                        }
                        Arc::make_mut(positions).insert(record.id, layout.message_offsets.len());
                    }
                }
                if let Some(boundary) = possible_request
                    .then(|| serde_json::from_str::<Boundary>(&line).ok())
                    .flatten()
                {
                    let meta = boundary.meta.unwrap_or_default();
                    if boundary.role == "user"
                        && !meta.steering
                        && meta.parent_tool_call_id.is_none()
                        && request_ids.insert(boundary.id.clone())
                    {
                        layout
                            .request_boundaries
                            .push((layout.message_count(), boundary.id));
                    }
                }
                layout.message_offsets.push(offset);
            }
            Some("compaction") => {
                layout.compaction_offsets.push(offset);
                if let Ok(preview) = serde_json::from_str::<CompactionPreview>(&line) {
                    layout.compaction_previews.push((offset, preview.into()));
                }
            }
            _ => {}
        }
        offset += read as u64;
        // A skipped multi-megabyte line must not leave its capacity attached to
        // every following read.
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    layout.file_len = offset;
    layout.last_revision_user = layout.revision_users.last().copied();
    Ok(layout)
}

/// Serialize one JSONL line with its `type` discriminator first.
///
/// Position matters for reads: `serde_json`'s map is sorted, so inserting the
/// key would place it after the payload and force a reader to walk a whole
/// multi-megabyte tool result before it can tell what the line is. Writing it
/// first makes classification a fixed-cost prefix check.
fn tagged(tag: &str, body: &impl Serialize) -> Result<String> {
    #[derive(Serialize)]
    struct Tagged<'a, T> {
        #[serde(rename = "type")]
        kind: &'a str,
        #[serde(flatten)]
        body: &'a T,
    }
    Ok(serde_json::to_string(&Tagged { kind: tag, body })?)
}

/// Session ids come from our own DB (UUIDs), but stay defensive: an id that
/// could traverse out of the sessions base gets no file at all.
fn safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn base_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("sessions")
}

fn path_for(data_dir: &Path, session_id: &str, suffix: &str) -> Result<PathBuf> {
    if !safe_session_id(session_id) {
        return Err(anyhow!("invalid session id: {session_id:?}"));
    }
    Ok(base_dir(data_dir).join(format!("{session_id}{suffix}")))
}

pub fn transcript_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    path_for(data_dir, session_id, ".jsonl")
}

pub fn revisions_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    path_for(data_dir, session_id, ".revisions.jsonl")
}

/// Bumped when the in-flight checkpoint shape changes incompatibly.
pub const INFLIGHT_SCHEMA: i64 = 1;

/// The assistant message currently streaming for one session, checkpointed
/// so a quit or crash mid-reply keeps the text the user already saw (D299).
///
/// One file per session, overwritten atomically on every checkpoint; it is
/// never appended to and never read by the sidecar. `turn_id` ties it to the
/// durable turn so recovery can tell a live reply from a stale leftover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InflightRecord {
    pub schema: i64,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// RFC3339 stamp of the checkpoint itself.
    pub saved_at: String,
    pub message: MessageRecord,
}

pub fn inflight_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    path_for(data_dir, session_id, ".inflight.json")
}

/// Atomically replace the session's in-flight checkpoint.
pub fn write_inflight(data_dir: &Path, session_id: &str, record: &InflightRecord) -> Result<()> {
    let path = inflight_path(data_dir, session_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    {
        let mut file = File::create(&tmp)?;
        file.write_all(serde_json::to_string(record)?.as_bytes())?;
        file.write_all(b"\n")?;
        file.flush()?;
        file.sync_data()?;
    }
    swap_into_place(&tmp, &path)
}

/// Load the session's in-flight checkpoint. A missing or unreadable file is
/// `None`: a torn checkpoint is worth less than the transcript it would sit in.
pub fn read_inflight(data_dir: &Path, session_id: &str) -> Result<Option<InflightRecord>> {
    let path = inflight_path(data_dir, session_id)?;
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    match serde_json::from_str::<InflightRecord>(raw.trim()) {
        Ok(record) if record.schema == INFLIGHT_SCHEMA => Ok(Some(record)),
        Ok(_) => Ok(None),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "skipping invalid inflight checkpoint");
            Ok(None)
        }
    }
}

/// Remove the session's in-flight checkpoint; a missing file is not an error.
pub fn remove_inflight(data_dir: &Path, session_id: &str) -> Result<()> {
    let path = inflight_path(data_dir, session_id)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("remove {}", path.display())),
    }
}

/// Session ids that currently own an in-flight checkpoint file.
pub fn list_inflight_sessions(data_dir: &Path) -> Result<Vec<String>> {
    let dir = base_dir(data_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("read {}", dir.display())),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let name = entry?.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(id) = name.strip_suffix(".inflight.json") {
            if safe_session_id(id) {
                ids.push(id.to_string());
            }
        }
    }
    ids.sort();
    Ok(ids)
}

/// Session ids that still have a live transcript file. Used to restore a
/// missing SQLite sessions row after a WAL/index loss (D318).
pub fn list_transcript_sessions(data_dir: &Path) -> Result<Vec<String>> {
    let dir = base_dir(data_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("read {}", dir.display())),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let name = entry?.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(id) = name.strip_suffix(".jsonl") {
            if id.ends_with(".revisions") {
                continue;
            }
            if safe_session_id(id) {
                ids.push(id.to_string());
            }
        }
    }
    ids.sort();
    Ok(ids)
}

/// Durable single-line append shared by transcript and revision writers.
/// `header` is written first when the file does not exist yet.
fn append_line(path: &Path, header: Option<String>, line: String) -> Result<()> {
    let _mutation = observation::Mutation::begin(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let fresh = !path.exists();
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let mut buf = String::new();
    if fresh {
        if let Some(header) = header {
            buf.push_str(&header);
            buf.push('\n');
        }
    } else if !ends_with_newline(path)? {
        // A crash mid-append left a torn tail. `scan_layout` tolerates it on
        // read, but appending straight after it would fuse the torn bytes and
        // this record into one invalid line and lose both. Terminate the torn
        // line first so this record starts on its own line.
        buf.push('\n');
    }
    buf.push_str(&line);
    buf.push('\n');
    file.write_all(buf.as_bytes())?;
    file.flush()?;
    // Message durability matches the DB's WAL synchronous=NORMAL guarantees.
    file.sync_data()?;
    Ok(())
}

/// Whether a non-empty file ends in a newline; an empty file counts as
/// terminated so the header path above stays untouched.
fn ends_with_newline(path: &Path) -> Result<bool> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    if len == 0 {
        return Ok(true);
    }
    file.seek(SeekFrom::End(-1))?;
    let mut last = [0u8; 1];
    std::io::Read::read_exact(&mut file, &mut last)?;
    Ok(last[0] == b'\n')
}

fn header_line(session_id: &str, session_created_at: &str) -> Result<String> {
    tagged(
        "session",
        &SessionHeader {
            schema: TRANSCRIPT_SCHEMA,
            session_id: session_id.to_string(),
            created_at: session_created_at.to_string(),
        },
    )
}

/// Append one message to the live transcript, creating the file (with its
/// session header) on first write.
pub fn append_message(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    record: &MessageRecord,
) -> Result<()> {
    let path = transcript_path(data_dir, session_id)?;
    append_line(
        &path,
        Some(header_line(session_id, session_created_at)?),
        tagged("message", record)?,
    )
    .with_context(|| format!("append transcript {}", path.display()))
}

/// Append a model-context checkpoint without rewriting visible messages.
pub fn append_compaction(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    record: &CompactionRecord,
) -> Result<()> {
    let path = transcript_path(data_dir, session_id)?;
    append_line(
        &path,
        Some(header_line(session_id, session_created_at)?),
        tagged("compaction", record)?,
    )
    .with_context(|| format!("append compaction {}", path.display()))
}

/// Load the live transcript. A missing file is an empty transcript; unknown
/// line types and a torn trailing line are skipped, not errors.
pub fn read_transcript(data_dir: &Path, session_id: &str) -> Result<Vec<MessageRecord>> {
    Ok(read_transcript_window(data_dir, session_id, 0, None)?.messages)
}

/// Read a message window using a precomputed layout, seeking directly to the
/// first selected line.
///
/// `message_start` and `message_limit` are physical message-line positions,
/// the same coordinate space as [`TranscriptLayout::message_count`]. Unlike a
/// sequential scan, the cost here is proportional to the window, not to the
/// history in front of it. Compaction lines are always returned in full: the
/// newest element is required for model context. Display-only callers should
/// use `read_transcript_page_with_layout` to avoid decoding old payloads.
#[derive(Clone, Copy, PartialEq)]
enum CheckpointRead {
    Full,
    Page,
    None,
}

#[cfg(test)]
thread_local! { pub(crate) static INDEXED_CHECKPOINT_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

#[cfg(test)]
thread_local! { pub(crate) static INDEXED_MESSAGE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

// Full canonical passes and logical bytes (excluding layout/page reads).
#[cfg(test)]
thread_local! { pub(crate) static FULL_TRANSCRIPT_READ_IO: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) }; }

// Logical line bytes consumed (not OS read-ahead), shared by layout scans,
// legacy identity lookup, and selected-message reads. Thread-local for parallel tests.
#[cfg(test)]
thread_local! { pub(crate) static LAYOUT_READ_IO: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) }; }

#[cfg(test)]
fn record_layout_read(bytes: usize) {
    if bytes > 0 {
        LAYOUT_READ_IO.with(|io| {
            let (lines, total) = io.get();
            io.set((lines + 1, total + bytes));
        });
    }
}

// Bytes a byte-range rewrite copied. A tail deletion can shorten the file
// instead, which is the difference this counter makes observable.
#[cfg(test)]
thread_local! { pub(crate) static REWRITE_COPY_IO: std::cell::Cell<u64> = const { std::cell::Cell::new(0) }; }

pub fn read_transcript_window_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_start: usize,
    message_limit: Option<usize>,
) -> Result<TranscriptRead> {
    read_indexed_window(
        data_dir,
        session_id,
        layout,
        message_start,
        message_limit,
        CheckpointRead::Full,
    )
}

/// Display pages retain all lightweight marks and only the newest full checkpoint.
pub fn read_transcript_page_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_start: usize,
    message_limit: Option<usize>,
) -> Result<TranscriptRead> {
    read_indexed_window(
        data_dir,
        session_id,
        layout,
        message_start,
        message_limit,
        CheckpointRead::Page,
    )
}

// Reserve headroom for the UI message projection and RPC envelope. Apply this
// to the active window only, never to the size of the archived session.
const MAX_CONTEXT_SOURCE_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct ContextWindowTooLarge;

impl std::fmt::Display for ContextWindowTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Session context exceeds the host restore limit")
    }
}

impl std::error::Error for ContextWindowTooLarge {}

/// Full-fidelity input for read-only context reconstruction. Never load old full checkpoints.
pub fn read_context_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
) -> Result<TranscriptRead> {
    read_context_with_budget(data_dir, session_id, layout, MAX_CONTEXT_SOURCE_BYTES)
}

fn read_context_with_budget(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    budget: u64,
) -> Result<TranscriptRead> {
    let checkpoint_bytes = layout
        .compaction_previews
        .last()
        .map_or(0, |(offset, _)| layout.checkpoint_source_bytes(*offset));
    let message_budget = budget
        .checked_sub(checkpoint_bytes)
        .ok_or(ContextWindowTooLarge)?;
    let mut latest = read_transcript_page_with_layout(
        data_dir,
        session_id,
        layout,
        layout.message_count(),
        Some(0),
    )?;
    let checkpoint = latest.compactions.pop();
    let mut start = 0;
    if let Some(ref checkpoint) = checkpoint {
        if let Some(index) =
            find_message_position(data_dir, session_id, layout, &checkpoint.through_message_id)?
        {
            // Include the containing request so steering and tool boundaries replay correctly.
            start = layout
                .request_boundaries
                .iter()
                .rev()
                .find(|(position, _)| *position <= index)
                .map(|(position, _)| *position)
                .unwrap_or(0);
        }
    }
    if layout.context_message_bytes(start) > message_budget {
        return Err(ContextWindowTooLarge.into());
    }
    let mut read = read_transcript_messages_with_layout(data_dir, session_id, layout, start, None)?;
    read.compactions = checkpoint.into_iter().collect();
    Ok(read)
}

/// Boundary extension must not reload the checkpoint chain for every prefix.
pub fn read_transcript_messages_with_layout(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_start: usize,
    message_limit: Option<usize>,
) -> Result<TranscriptRead> {
    read_indexed_window(
        data_dir,
        session_id,
        layout,
        message_start,
        message_limit,
        CheckpointRead::None,
    )
}

fn read_indexed_window(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    message_start: usize,
    message_limit: Option<usize>,
    checkpoints: CheckpointRead,
) -> Result<TranscriptRead> {
    let path = transcript_path(data_dir, session_id)?;
    let mut out = TranscriptRead::default();
    if checkpoints == CheckpointRead::Page {
        out.compactions.extend(
            layout
                .compaction_previews
                .iter()
                .take(layout.compaction_previews.len().saturating_sub(1))
                .map(|(_, preview)| preview.clone()),
        );
    }
    let total = layout.message_count();
    let start = message_start.min(total);
    let end = message_limit
        .map(|limit| start.saturating_add(limit).min(total))
        .unwrap_or(total);

    // Every offset that has to be visited, in ascending file order, so one
    // forward-only reader can serve both kinds without seeking backwards.
    let mut wanted: Vec<(u64, bool)> =
        Vec::with_capacity(end.saturating_sub(start) + layout.compaction_offsets.len());
    wanted.extend(
        layout.message_offsets[start..end]
            .iter()
            .map(|offset| (*offset, true)),
    );
    match checkpoints {
        CheckpointRead::Full => wanted.extend(
            layout
                .compaction_offsets
                .iter()
                .map(|offset| (*offset, false)),
        ),
        CheckpointRead::Page => wanted.extend(
            layout
                .compaction_previews
                .last()
                .map(|(offset, _)| (*offset, false)),
        ),
        CheckpointRead::None => {}
    }
    if wanted.is_empty() {
        return Ok(out);
    }
    wanted.sort_unstable_by_key(|(offset, _)| *offset);

    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    for (offset, is_message) in wanted {
        reader
            .seek(SeekFrom::Start(offset))
            .with_context(|| format!("seek {}", path.display()))?;
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            continue;
        }
        #[cfg(test)]
        record_layout_read(line.len());
        let trimmed = line.trim();
        if is_message {
            #[cfg(test)]
            INDEXED_MESSAGE_READS.with(|count| count.set(count.get() + 1));
            match serde_json::from_str::<MessageRecord>(trimmed) {
                Ok(record) => out.messages.push(record),
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "skipping invalid message line");
                }
            }
        } else {
            #[cfg(test)]
            INDEXED_CHECKPOINT_READS.with(|count| count.set(count.get() + 1));
            match serde_json::from_str::<CompactionRecord>(trimmed) {
                Ok(record) => out.compactions.push(record),
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "skipping invalid compaction line");
                }
            }
        }
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// Read a message window without materializing the whole JSONL file. Message
/// positions are zero-based and count message lines in file order. A `None`
/// limit reads through the end, which is the full-history path used by the
/// sidecar when it reconstructs model context.
pub fn read_transcript_window(
    data_dir: &Path,
    session_id: &str,
    message_start: usize,
    message_limit: Option<usize>,
) -> Result<TranscriptRead> {
    let path = transcript_path(data_dir, session_id)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(TranscriptRead::default()),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    #[cfg(test)]
    if message_start == 0 && message_limit.is_none() {
        FULL_TRANSCRIPT_READ_IO.with(|io| {
            let (passes, bytes) = io.get();
            io.set((passes + 1, bytes));
        });
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let end = message_limit.map(|limit| message_start.saturating_add(limit));
    let mut message_index = 0usize;
    let mut out = TranscriptRead::default();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        #[cfg(test)]
        if message_start == 0 && message_limit.is_none() {
            FULL_TRANSCRIPT_READ_IO.with(|io| {
                let (passes, bytes) = io.get();
                io.set((passes, bytes + line.len()));
            });
        }
        // Classify by a bounded prefix scan: a full parse here walks every byte
        // of a large tool payload before the line is even selected.
        let Some(kind) = sniff_line_kind(line.trim_end()) else {
            tracing::warn!(path = %path.display(), "skipping unparseable transcript line");
            continue;
        };
        match kind {
            "message" => {
                let index = message_index;
                message_index += 1;
                let selected = index >= message_start && end.is_none_or(|limit| index < limit);
                if selected {
                    match serde_json::from_str::<MessageRecord>(line.trim()) {
                        Ok(record) => out.messages.push(record),
                        Err(error) => {
                            tracing::warn!(path = %path.display(), %error, "skipping invalid message line");
                        }
                    }
                }
            }
            "compaction" => match serde_json::from_str::<CompactionRecord>(line.trim()) {
                Ok(record) => out.compactions.push(record),
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "skipping invalid compaction line");
                }
            },
            _ => {}
        }
        // A skipped 50 MB line must not leave its capacity attached to every
        // following read. The selected full-history path intentionally keeps
        // the buffer reusable because it is already paying for every record.
        if message_limit.is_some() && line.capacity() > 1024 * 1024 {
            line = String::new();
        }
    }
    Ok(out)
}

/// Read the full transcript and checkpoints in one pass. This is kept as a
/// separate helper so callers that need both do not accidentally regress to
/// two complete file reads.
pub fn read_transcript_with_compactions(
    data_dir: &Path,
    session_id: &str,
) -> Result<TranscriptRead> {
    read_transcript_window(data_dir, session_id, 0, None)
}

/// Return every valid compaction checkpoint in append order.
pub fn read_compactions(data_dir: &Path, session_id: &str) -> Result<Vec<CompactionRecord>> {
    Ok(read_transcript_with_compactions(data_dir, session_id)?.compactions)
}

/// Atomically replace the live transcript (compaction, revision switch,
/// import): write a sibling temp file, fsync, rename over the target.
pub fn write_transcript(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
) -> Result<()> {
    write_transcript_with_compactions(data_dir, session_id, session_created_at, records, &[])
}

/// Atomically replace visible messages and retain the checkpoint chain, in
/// append order. A rewrite drops whichever records the caller filtered out,
/// which is how a truncated anchor invalidates a single checkpoint without
/// discarding the rest of the chain.
pub fn write_transcript_with_compactions(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
) -> Result<()> {
    let path = transcript_path(data_dir, session_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("jsonl.tmp");
    {
        let file = File::create(&tmp)?;
        let mut writer = BufWriter::new(file);
        writer.write_all(header_line(session_id, session_created_at)?.as_bytes())?;
        writer.write_all(b"\n")?;
        for record in records {
            writer.write_all(tagged("message", record)?.as_bytes())?;
            writer.write_all(b"\n")?;
        }
        for record in compactions {
            writer.write_all(tagged("compaction", record)?.as_bytes())?;
            writer.write_all(b"\n")?;
        }
        writer.flush()?;
        writer.get_ref().sync_data()?;
    }
    swap_into_place(&tmp, &path)
}

/// Swap a fully written temp file over its target. Windows cannot rename over
/// an existing file (D010: Windows post-MVP); on POSIX the plain rename keeps
/// the replacement atomic.
fn swap_into_place(tmp: &Path, path: &Path) -> Result<()> {
    let _mutation = observation::Mutation::begin(path);
    #[cfg(windows)]
    let _ = fs::remove_file(path);
    fs::rename(tmp, path).with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}

/// Replace a single non-user row under the host lock. A duplicate or torn
/// history needs the canonical rewrite, which handles every copy of the ID.
pub(crate) fn replace_indexed_reply(
    data_dir: &Path,
    session_id: &str,
    layout: &mut TranscriptLayout,
    record: &MessageRecord,
) -> Result<bool> {
    use std::io::Read;
    if !layout.has_unique_complete_positions() || layout.metrics.len() != layout.message_count() {
        return Ok(false);
    }
    let Some(position) = find_message_position(data_dir, session_id, layout, &record.id)? else {
        return Ok(false);
    };
    let path = transcript_path(data_dir, session_id)?;
    let mut source = BufReader::with_capacity(256 * 1024, File::open(&path)?);
    if source.get_ref().metadata()?.len() != layout.file_len {
        return Ok(false);
    }
    let start = layout.message_offsets[position];
    source.seek(SeekFrom::Start(start))?;
    let mut line = String::new();
    let old_len = source.read_line(&mut line)? as u64;
    #[cfg(test)]
    record_layout_read(line.len());
    let previous: MessageRecord = serde_json::from_str(&line)?;
    if previous.id != record.id
        || previous.role != record.role
        || !matches!(record.role.as_str(), "assistant" | "tool")
    {
        return Ok(false);
    }
    let mut replacement = tagged("message", record)?;
    replacement.push('\n');
    if replacement == line {
        return Ok(true);
    }
    let end = start + old_len;
    let tmp = path.with_extension("jsonl.tmp");
    source.rewind()?;
    let write = || -> Result<()> {
        let mut sink = BufWriter::with_capacity(256 * 1024, File::create(&tmp)?);
        if std::io::copy(&mut source.by_ref().take(start), &mut sink)? != start {
            anyhow::bail!("short transcript prefix");
        }
        sink.write_all(replacement.as_bytes())?;
        source.seek(SeekFrom::Start(end))?;
        if std::io::copy(&mut source, &mut sink)? != layout.file_len - end {
            anyhow::bail!("transcript changed during replacement");
        }
        sink.flush()?;
        sink.get_ref().sync_data()?;
        drop(sink);
        drop(source);
        if fs::metadata(&path)?.len() != layout.file_len {
            anyhow::bail!("transcript changed before replacement");
        }
        let _mutation = observation::Mutation::begin(&path);
        fs::rename(&tmp, &path)?;
        Ok(())
    };
    if let Err(error) = write() {
        if let Err(cleanup) = fs::remove_file(&tmp) {
            if cleanup.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(%cleanup, "could not remove transcript temporary file");
            }
        }
        return Err(error);
    }
    // Only byte coordinates and the replaced row's metrics can change.
    // User boundaries, revision positions and all IDs retain their ordinals.
    let shift = |offset: &mut u64| {
        if *offset >= end {
            *offset = *offset - old_len + replacement.len() as u64;
        }
    };
    layout
        .message_offsets
        .iter_mut()
        .skip(position + 1)
        .for_each(shift);
    layout.compaction_offsets.iter_mut().for_each(shift);
    for (offset, _) in &mut layout.compaction_previews {
        shift(offset);
    }
    shift(&mut layout.file_len);
    Arc::make_mut(&mut layout.metrics)[position] = RowMetric::from_record(record);
    Ok(true)
}

/// Rewrite exactly one message line, copying every other line through
/// verbatim. Returns false when the id is not in the file.
///
/// The file is re-read here instead of being handed in by the caller, so a line
/// appended between the caller's own read and this write survives. That is the
/// difference that matters: a metadata stamp must never cost the transcript its
/// newest messages the way a full `write_transcript` from a stale snapshot does.
pub fn update_message(data_dir: &Path, session_id: &str, record: &MessageRecord) -> Result<bool> {
    let path = transcript_path(data_dir, session_id)?;
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let replacement = tagged("message", record)?;
    let mut body = String::with_capacity(raw.len() + replacement.len());
    let mut replaced = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        let is_target = !trimmed.is_empty()
            && serde_json::from_str::<Value>(trimmed).is_ok_and(|value| {
                value.get("type").and_then(Value::as_str) == Some("message")
                    && value.get("id").and_then(Value::as_str) == Some(record.id.as_str())
            });
        // A retried append can leave the same id on two lines; keep-last dedupe
        // means every copy has to carry the new metadata.
        if is_target {
            body.push_str(&replacement);
            replaced = true;
        } else {
            body.push_str(line);
        }
        body.push('\n');
    }
    if !replaced {
        return Ok(false);
    }
    let tmp = path.with_extension("jsonl.tmp");
    {
        let file = File::create(&tmp)?;
        let mut writer = BufWriter::new(file);
        writer.write_all(body.as_bytes())?;
        writer.flush()?;
        writer.get_ref().sync_data()?;
    }
    swap_into_place(&tmp, &path)?;
    Ok(true)
}

/// Identity of one physical message line: enough to maintain the search index
/// without materializing the record's blocks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageIdentity {
    pub id: String,
    pub role: String,
}

/// Read only the identity fields of one message line.
fn parse_message_identity(line: &str) -> Option<MessageIdentity> {
    #[derive(Deserialize)]
    struct Identity {
        id: String,
        role: String,
    }
    serde_json::from_str::<Identity>(line.trim())
        .ok()
        .map(|identity| MessageIdentity {
            id: identity.id,
            role: identity.role,
        })
}

/// Resolve what one message deletion owns, reading only the lines involved.
///
/// A human request owns the non-user lines that follow it up to the next human
/// request; every other role owns only itself. That is the same scope the
/// whole-transcript rewrite decided from a materialized history, but the cost
/// here is one round instead of the whole file. A line that cannot be read as a
/// message is dropped by the rewrite and never counted, exactly like the
/// record-based rebuild that silently omitted it.
pub fn removal_scope(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    start: usize,
) -> Result<(usize, Vec<MessageIdentity>)> {
    let total = layout.message_count();
    if start >= total {
        return Err(anyhow!("message position is outside the transcript"));
    }
    let path = transcript_path(data_dir, session_id)?;
    let mut reader = BufReader::with_capacity(
        64 * 1024,
        File::open(&path).with_context(|| format!("read {}", path.display()))?,
    );
    let mut line = String::new();
    let mut removed = Vec::new();
    for position in start..total {
        reader
            .seek(SeekFrom::Start(layout.message_offsets[position]))
            .with_context(|| format!("seek {}", path.display()))?;
        line.clear();
        anyhow::ensure!(reader.read_line(&mut line)? != 0, "stale transcript layout");
        #[cfg(test)]
        record_layout_read(line.len());
        let identity = parse_message_identity(&line)
            .ok_or_else(|| anyhow!("unreadable message in deletion range"))?;
        // A skipped multi-megabyte line must not leave its capacity attached to
        // every following read.
        if line.capacity() > 1024 * 1024 {
            line = String::new();
        }
        if position == start {
            let owns_round = identity.role == "user";
            removed.push(identity);
            if !owns_round {
                return Ok((start + 1, removed));
            }
            continue;
        }
        if identity.role == "user" {
            return Ok((position, removed));
        }
        removed.push(identity);
    }
    Ok((total, removed))
}

/// Preserve previous bytes until the associated SQL transaction commits.
/// Tail backups copy only the suffix; replacements retain the original inode.
#[derive(Debug)]
pub struct TranscriptBackup {
    path: PathBuf,
    backup: PathBuf,
    tail_from: Option<u64>,
    active: bool,
}

impl TranscriptBackup {
    pub fn capture(data_dir: &Path, session_id: &str, tail_from: Option<u64>) -> Result<Self> {
        Self::capture_path(transcript_path(data_dir, session_id)?, tail_from)
    }

    pub fn capture_inflight(data_dir: &Path, session_id: &str) -> Result<Self> {
        Self::capture_path(inflight_path(data_dir, session_id)?, None)
    }

    fn capture_path(path: PathBuf, tail_from: Option<u64>) -> Result<Self> {
        let backup = path.with_extension(format!("delete-{}.bak", uuid::Uuid::new_v4()));
        if let Some(from) = tail_from {
            let mut source = File::open(&path)?;
            source.seek(SeekFrom::Start(from))?;
            let mut sink = File::create(&backup)?;
            std::io::copy(&mut source, &mut sink)?;
            sink.sync_all()?;
        } else if fs::hard_link(&path, &backup).is_err() {
            fs::copy(&path, &backup)?;
            File::open(&backup)?.sync_all()?;
        }
        Ok(Self {
            path,
            backup,
            tail_from,
            active: true,
        })
    }

    pub fn rollback(mut self) -> Result<()> {
        self.restore()
    }

    fn restore(&mut self) -> Result<()> {
        if !self.active {
            return Ok(());
        }
        let _mutation = observation::Mutation::begin(&self.path);
        if let Some(from) = self.tail_from {
            let mut source = File::open(&self.backup)?;
            let len = from + source.metadata()?.len();
            let mut sink = OpenOptions::new().write(true).open(&self.path)?;
            sink.seek(SeekFrom::Start(from))?;
            std::io::copy(&mut source, &mut sink)?;
            sink.set_len(len)?;
            sink.sync_all()?;
        } else {
            fs::rename(&self.backup, &self.path)?;
        }
        self.active = false;
        let _ = fs::remove_file(&self.backup);
        Ok(())
    }

    pub fn commit(mut self) {
        self.active = false;
        if let Err(error) = fs::remove_file(&self.backup) {
            tracing::warn!(%error, path = %self.backup.display(), "could not remove committed deletion backup");
        }
    }
}

impl Drop for TranscriptBackup {
    fn drop(&mut self) {
        if let Err(error) = self.restore() {
            tracing::error!(%error, backup = %self.backup.display(), "could not restore transcript after failed deletion");
        }
    }
}

/// Outcome of deleting one physical message range from a transcript in place.
#[derive(Debug)]
pub struct TranscriptRewrite {
    /// Layout describing the file that was just written. It is derived data, so
    /// carrying it forward keeps the next read from rescanning the history that
    /// did not change.
    pub layout: TranscriptLayout,
    /// Checkpoints dropped because their boundary no longer survives.
    pub dropped_compactions: usize,
    pub backup: TranscriptBackup,
}

/// Delete the physical message lines `[start, end)` from the live transcript.
///
/// Surviving bytes are copied verbatim, so a message body is never parsed into a
/// record and re-serialized: the file keeps its exact payloads, including tool
/// results and collaboration provenance. A checkpoint is retained while its
/// through id survives and its optional first-kept id still precedes it, which
/// is the chain the record-based rewrite used to filter, and a line past the
/// validated prefix (a torn append) is not carried into the new file.
pub fn remove_message_range(
    data_dir: &Path,
    session_id: &str,
    layout: &TranscriptLayout,
    start: usize,
    end: usize,
) -> Result<TranscriptRewrite> {
    let total = layout.message_count();
    anyhow::ensure!(start < end && end <= total, "invalid message range");
    let path = transcript_path(data_dir, session_id)?;
    let from = layout.message_offsets[start];
    let to = layout
        .message_offsets
        .get(end)
        .copied()
        .unwrap_or(layout.file_len);
    let positions = layout.message_positions.as_deref();
    anyhow::ensure!(
        positions.is_some() || layout.compaction_offsets.is_empty(),
        "transcript layout is missing its identity index"
    );
    // Last surviving physical position of an id, or None when its only copy is
    // inside the deleted range.
    let survivor = |id: &str| -> Option<usize> {
        positions
            .and_then(|positions| positions.get(id).copied())
            .filter(|position| *position < start || *position >= end)
    };
    let previews: HashMap<u64, &CompactionRecord> = layout
        .compaction_previews
        .iter()
        .map(|(offset, record)| (*offset, record))
        .collect();
    let checkpoint_survives = |record: &CompactionRecord| -> bool {
        let Some(through) = survivor(&record.through_message_id) else {
            return false;
        };
        record
            .first_kept_message_id
            .as_deref()
            .is_none_or(|id| survivor(id).is_some_and(|first| first <= through))
    };
    // Plan the chain before touching the file: a checkpoint whose boundary no
    // longer exists is dropped wherever it sits, exactly like the record-based
    // rewrite filtered the chain it re-serialized. An unreadable checkpoint line
    // cannot be revalidated and is dropped for the same reason.
    let dropped_checkpoints: std::collections::HashSet<u64> = layout
        .compaction_offsets
        .iter()
        .filter(|offset| {
            !previews
                .get(offset)
                .is_some_and(|preview| checkpoint_survives(preview))
        })
        .copied()
        .collect();
    let dropped_compactions = dropped_checkpoints.len();

    // A deletion that owns the end of the file only has to shorten it: the bytes
    // a full copy would write are exactly this prefix. A surviving checkpoint
    // inside the range blocks this, because its line still has to be kept, and so
    // does a file the layout does not fully describe.
    if end == total
        && fs::metadata(&path)?.len() == layout.file_len
        && !dropped_checkpoints.iter().any(|offset| *offset < from)
        && !layout
            .compaction_offsets
            .iter()
            .any(|offset| *offset >= from && !dropped_checkpoints.contains(offset))
    {
        let backup = TranscriptBackup::capture(data_dir, session_id, Some(from))?;
        let _mutation = observation::Mutation::begin(&path);
        let file = OpenOptions::new().write(true).open(&path)?;
        file.set_len(from)?;
        file.sync_data()?;
        drop(file);
        let revision_users: Vec<usize> = layout
            .revision_users
            .iter()
            .copied()
            .filter(|position| *position < start)
            .collect();
        return Ok(TranscriptRewrite {
            layout: TranscriptLayout {
                message_offsets: layout.message_offsets[..start].to_vec(),
                metrics: Arc::new(layout.metrics.iter().take(start).copied().collect()),
                message_positions: layout.message_positions.as_ref().map(|positions| {
                    Arc::new(
                        positions
                            .iter()
                            .filter(|(_, position)| **position < start)
                            .map(|(id, position)| (id.clone(), *position))
                            .collect(),
                    )
                }),
                last_revision_user: revision_users.last().copied(),
                revision_users,
                incomplete_line: false,
                page_only: false,
                request_boundaries: layout
                    .request_boundaries
                    .iter()
                    .filter(|(position, _)| *position < start)
                    .cloned()
                    .collect(),
                compaction_offsets: layout
                    .compaction_offsets
                    .iter()
                    .copied()
                    .filter(|offset| *offset < from)
                    .collect(),
                compaction_previews: layout
                    .compaction_previews
                    .iter()
                    .filter(|(offset, _)| *offset < from)
                    .cloned()
                    .collect(),
                file_len: from,
            },
            dropped_compactions,
            backup,
        });
    }

    let tmp = path.with_extension("jsonl.tmp");
    let mut source = BufReader::with_capacity(
        256 * 1024,
        File::open(&path).with_context(|| format!("read {}", path.display()))?,
    );
    let mut sink = BufWriter::with_capacity(256 * 1024, File::create(&tmp)?);
    let mut line: Vec<u8> = Vec::new();
    let mut offset = 0u64;
    let mut written = 0u64;
    let mut next_message = 0usize;
    let mut next_checkpoint = 0usize;
    let mut message_offsets = Vec::with_capacity(total - (end - start));
    let mut compaction_offsets = Vec::with_capacity(layout.compaction_offsets.len());
    let mut compaction_previews = Vec::with_capacity(layout.compaction_previews.len());
    let mut stale_layout = false;
    loop {
        line.clear();
        let read = source.read_until(b'\n', &mut line)?;
        if read == 0 {
            break;
        }
        let line_start = offset;
        offset += read as u64;
        // Only a torn trailing line can sit past the validated prefix, and a
        // rewrite has always dropped those rather than keep a half record. A
        // complete line there means the layout describes an older file.
        if line_start >= layout.file_len {
            stale_layout = line.ends_with(b"\n");
            break;
        }
        let is_message = layout.message_offsets.get(next_message) == Some(&line_start);
        let is_checkpoint = layout.compaction_offsets.get(next_checkpoint) == Some(&line_start);
        if is_message {
            next_message += 1;
        }
        if is_checkpoint {
            next_checkpoint += 1;
        }
        let inside = line_start >= from && line_start < to;
        let keep = if is_message {
            !inside
        } else if is_checkpoint {
            !dropped_checkpoints.contains(&line_start)
        } else {
            !inside
        };
        if !keep {
            continue;
        }
        sink.write_all(&line)?;
        #[cfg(test)]
        REWRITE_COPY_IO.with(|io| io.set(io.get() + read as u64));
        if is_message {
            message_offsets.push(written);
        }
        if is_checkpoint {
            compaction_offsets.push(written);
            if let Some(preview) = previews.get(&line_start) {
                compaction_previews.push((written, CompactionRecord::clone(*preview)));
            }
        }
        written += read as u64;
        // Do not keep a huge skipped line's capacity attached to the buffer.
        if line.capacity() > 1024 * 1024 {
            line = Vec::new();
        }
    }
    // Fail closed on a layout that does not describe this file: the rewrite is
    // still only a temp file, so a mismatch costs the copy and never the
    // transcript.
    if stale_layout || next_message != total || next_checkpoint != layout.compaction_offsets.len() {
        drop(sink);
        let _ = fs::remove_file(&tmp);
        return Err(anyhow!(
            "transcript layout does not describe {}",
            path.display()
        ));
    }
    sink.flush()?;
    sink.get_ref().sync_data()?;
    drop(sink);
    drop(source);
    let backup = TranscriptBackup::capture(data_dir, session_id, None)?;
    swap_into_place(&tmp, &path)?;

    let removed_count = end - start;
    // Surviving coordinates move left by the deleted span; everything before it
    // is untouched because the removal is one contiguous run of message lines.
    let shift = |position: usize| -> Option<usize> {
        if position < start {
            Some(position)
        } else if position >= end {
            Some(position - removed_count)
        } else {
            None
        }
    };
    let message_positions = positions.map(|positions| {
        let mut moved = HashMap::with_capacity(positions.len());
        for (id, position) in positions {
            if let Some(position) = shift(*position) {
                moved.insert(id.clone(), position);
            }
        }
        Arc::new(moved)
    });
    let request_boundaries = layout
        .request_boundaries
        .iter()
        .filter_map(|(position, id)| shift(*position).map(|position| (position, id.clone())))
        .collect();
    let revision_users: Vec<usize> = layout
        .revision_users
        .iter()
        .filter_map(|position| shift(*position))
        .collect();
    Ok(TranscriptRewrite {
        layout: TranscriptLayout {
            message_offsets,
            metrics: Arc::new(
                layout
                    .metrics
                    .iter()
                    .enumerate()
                    .filter_map(|(i, v)| shift(i).map(|_| *v))
                    .collect(),
            ),
            message_positions,
            last_revision_user: revision_users.last().copied(),
            revision_users,
            incomplete_line: false,
            page_only: false,
            request_boundaries,
            compaction_offsets,
            compaction_previews,
            file_len: written,
        },
        dropped_compactions,
        backup,
    })
}

// Large legacy archives contain many unrelated branches. Keep their bytes
// intact and atomically supersede just the refreshed key alongside the archive.
const LARGE_REVISION_ARCHIVE: u64 = 64 * 1024 * 1024;

fn branch_snapshot_path(archive: &Path, root: &str, index: i64) -> PathBuf {
    use sha2::{Digest, Sha256};
    let key = hex::encode(Sha256::digest(root.as_bytes()));
    archive
        .with_extension("d")
        .join(format!("{key}.{index}.json"))
}

fn write_branch_snapshot(path: &Path, record: &RevisionRecord) -> Result<()> {
    fs::create_dir_all(path.parent().context("missing branch directory")?)?;
    let tmp = path.with_extension("tmp");
    let mut writer = BufWriter::with_capacity(128 * 1024, File::create(&tmp)?);
    serde_json::to_writer(&mut writer, record)?;
    writer.flush()?;
    writer.get_ref().sync_all()?;
    drop(writer);
    // std::fs::rename replaces an existing file on Windows and Unix. Keep
    // the previous complete snapshot accessible until the replacement lands.
    fs::rename(&tmp, path).with_context(|| format!("replace {}", path.display()))
}

/// Append one archived branch. The file is append-only: the active revision
/// flag lives in the DB index, so switching revisions never rewrites it.
pub fn append_revision(data_dir: &Path, session_id: &str, record: &RevisionRecord) -> Result<()> {
    let path = revisions_path(data_dir, session_id)?;
    let snapshot = branch_snapshot_path(&path, &record.root_user_id, record.revision_index);
    if snapshot.try_exists()? {
        return write_branch_snapshot(&snapshot, record);
    }
    append_line(&path, None, tagged("revision", record)?)
        .with_context(|| format!("append revisions {}", path.display()))
}

/// Atomically replace every older payload for one revision key with its latest
/// branch snapshot. A growing active branch is refreshed after later turns;
/// appending the complete branch each time makes the file grow quadratically
/// and was responsible for multi-gigabyte `.revisions.jsonl` files.
pub fn replace_revision(data_dir: &Path, session_id: &str, record: &RevisionRecord) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RevisionKey {
        #[serde(rename = "type")]
        kind: String,
        root_user_id: String,
        revision_index: i64,
    }
    let path = revisions_path(data_dir, session_id)?;
    let snapshot = branch_snapshot_path(&path, &record.root_user_id, record.revision_index);
    if snapshot.try_exists()?
        || path
            .metadata()
            .is_ok_and(|meta| meta.len() >= LARGE_REVISION_ARCHIVE)
    {
        return write_branch_snapshot(&snapshot, record);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("jsonl.tmp");
    {
        let mut writer = BufWriter::new(File::create(&tmp)?);
        match File::open(&path) {
            Ok(file) => {
                let mut reader = BufReader::with_capacity(256 * 1024, file);
                let mut line = Vec::new();
                loop {
                    line.clear();
                    if reader.read_until(b'\n', &mut line)? == 0 {
                        break;
                    }
                    let trimmed = line.strip_suffix(b"\n").unwrap_or(&line);
                    let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
                    // Inspect the key only. Other branches can be hundreds of MB,
                    // and their original bytes are copied straight to the new file.
                    let is_target =
                        serde_json::from_slice::<RevisionKey>(trimmed).is_ok_and(|key| {
                            key.kind == "revision"
                                && key.root_user_id == record.root_user_id
                                && key.revision_index == record.revision_index
                        });
                    if !is_target {
                        writer.write_all(&line)?;
                        if !line.ends_with(b"\n") {
                            writer.write_all(b"\n")?;
                        }
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(error).with_context(|| format!("read {}", path.display()));
            }
        }
        writer.write_all(tagged("revision", record)?.as_bytes())?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        writer.get_ref().sync_data()?;
    }
    swap_into_place(&tmp, &path)
}

/// Find one archived branch by its family key and index (linear scan; the
/// file holds at most a handful of branches per root). The LAST match wins:
/// a crash between file append and index commit can leave a duplicate index
/// on disk, and the newest line is the one the DB accepted.
pub fn read_revision(
    data_dir: &Path,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
) -> Result<Option<RevisionRecord>> {
    let path = revisions_path(data_dir, session_id)?;
    let snapshot = branch_snapshot_path(&path, root_user_id, revision_index);
    match fs::read(&snapshot) {
        Ok(bytes) => {
            let current: RevisionRecord = serde_json::from_slice(&bytes)
                .with_context(|| format!("decode {}", snapshot.display()))?;
            anyhow::ensure!(
                current.root_user_id == root_user_id && current.revision_index == revision_index,
                "revision snapshot key mismatch"
            );
            return Ok(Some(current));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).with_context(|| format!("read {}", snapshot.display())),
    }
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    let mut found = None;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(|t| t.as_str()) != Some("revision") {
            continue;
        }
        let Ok(record) = serde_json::from_value::<RevisionRecord>(value) else {
            continue;
        };
        if record.root_user_id == root_user_id && record.revision_index == revision_index {
            found = Some(record);
        }
    }
    Ok(found)
}

/// Remove a session's transcript, revisions, and any temp leftover
/// (idempotent, best-effort). Called only from session deletion — transcript
/// files are user data and have no age/orphan sweep.
pub fn remove_session_files(data_dir: &Path, session_id: &str) {
    let Ok(transcript) = transcript_path(data_dir, session_id) else {
        return;
    };
    let _mutation = observation::Mutation::begin(&transcript);
    let Ok(revisions) = revisions_path(data_dir, session_id) else {
        return;
    };
    let Ok(inflight) = inflight_path(data_dir, session_id) else {
        return;
    };
    let branches = revisions.with_extension("d");
    if let Err(error) = fs::remove_dir_all(&branches) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(path = %branches.display(), %error, "revision cleanup failed");
        }
    }
    for path in [
        transcript.with_extension("jsonl.tmp"),
        transcript,
        revisions,
        inflight.with_extension("json.tmp"),
        inflight,
    ] {
        if let Err(error) = fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %path.display(), %error, "transcript cleanup failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn fast_display_scan_only_skips_definite_non_requests() {
        for input in [
            r#"{"id":"x","role":"tool","toolName":"Read"}"#,
            r#"{"id":"x","role":"assistant"}"#,
        ] {
            assert!(ends_in_non_request_role(input));
        }
        for input in [
            r#"{"role":"user","meta":{"id":"x","role":"tool","toolName":"Read"}}"#,
            r#"{"role":"user","text":"example: \"role\":\"assistant\""}"#,
            r#"{"role":"user","id":"x","toolName":"Read"}"#,
        ] {
            assert!(!ends_in_non_request_role(input));
        }
    }

    #[test]
    fn parallel_layout_matches_serial_across_line_splits() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("history");
        let mut body = String::new();
        for i in 0..28 {
            let mut message = record(&format!("m{}", i % 9), &"x".repeat(i * 7));
            message.meta = Some(json!({"revisionCount": i}));
            body.push_str(&tagged("message", &message).unwrap());
            body.push('\n');
            if i % 5 == 0 {
                body.push_str(&tagged("compaction", &compaction()).unwrap());
                body.push_str("\n{\"type\":\"message\",\"id\":\"m0\"}\n");
            }
        }
        body.push_str("{\"type\":\"message\"");
        fs::write(&path, &body).unwrap();
        let expected = scan_layout(&path, TranscriptLayout::default(), u64::MAX).unwrap();
        for workers in [2, 8, 32] {
            let actual = scan_layout_parallel(&path, body.len() as u64, workers, false).unwrap();
            assert_eq!(actual.message_offsets, expected.message_offsets);
            assert_eq!(actual.message_positions, expected.message_positions);
            assert_eq!(actual.request_boundaries, expected.request_boundaries);
            assert_eq!(actual.last_revision_user, expected.last_revision_user);
            assert_eq!(actual.compaction_offsets, expected.compaction_offsets);
            assert_eq!(
                serde_json::to_value(actual.compaction_previews).unwrap(),
                serde_json::to_value(&expected.compaction_previews).unwrap()
            );
            let page = scan_layout_parallel(&path, body.len() as u64, workers, true).unwrap();
            assert!(page.message_positions.is_none());
            assert_eq!(page.request_boundaries, actual.request_boundaries);
            assert_eq!(page.message_offsets, actual.message_offsets);
            assert_eq!(page.compaction_offsets, actual.compaction_offsets);
            assert_eq!(actual.file_len, expected.file_len);
            assert!(actual.incomplete_line);
        }
    }

    #[test]
    fn large_archive_replaces_only_one_branch_and_cleans_up_with_session() {
        let dir = tempdir().unwrap();
        let archive = revisions_path(dir.path(), "s1").unwrap();
        let mut revision = RevisionRecord {
            root_user_id: "../user".into(),
            revision_index: 1,
            created_at: "t".into(),
            messages: vec![record("old", "legacy")],
            turns: HashMap::new(),
        };
        append_revision(dir.path(), "s1", &revision).unwrap();
        revision.revision_index = 2;
        append_revision(dir.path(), "s1", &revision).unwrap();
        OpenOptions::new()
            .write(true)
            .open(&archive)
            .unwrap()
            .set_len(LARGE_REVISION_ARCHIVE)
            .unwrap();
        revision.messages = vec![record("new", "refreshed")];
        replace_revision(dir.path(), "s1", &revision).unwrap();
        assert_eq!(archive.metadata().unwrap().len(), LARGE_REVISION_ARCHIVE);
        assert_eq!(
            read_revision(dir.path(), "s1", "../user", 2)
                .unwrap()
                .unwrap()
                .messages[0]
                .id,
            "new"
        );
        assert_eq!(
            read_revision(dir.path(), "s1", "../user", 1)
                .unwrap()
                .unwrap()
                .messages[0]
                .id,
            "old"
        );
        revision.messages = vec![record("updated", "again")];
        replace_revision(dir.path(), "s1", &revision).unwrap();
        assert_eq!(
            read_revision(dir.path(), "s1", "../user", 2)
                .unwrap()
                .unwrap()
                .messages[0]
                .id,
            "updated"
        );
        assert_eq!(
            fs::read_dir(archive.with_extension("d")).unwrap().count(),
            1
        );
        remove_session_files(dir.path(), "s1");
        assert!(!archive.with_extension("d").exists());
        assert!(!archive.exists());
    }

    #[test]
    fn message_position_ignores_invalid_duplicates_and_nonmessages() {
        let dir = tempdir().unwrap();
        append_message(dir.path(), "ids", "t", &record("same", "old")).unwrap();
        append_message(dir.path(), "ids", "t", &record("middle", "middle")).unwrap();
        let layout = refresh_layout(dir.path(), "ids", TranscriptLayout::default()).unwrap();
        assert_eq!(
            find_message_position(dir.path(), "ids", &layout, "same").unwrap(),
            Some(0)
        );
        append_message(dir.path(), "ids", "t", &record("same", "new")).unwrap();
        let path = transcript_path(dir.path(), "ids").unwrap();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"type\":\"message\",\"id\":\"same\"}\n{\"type\":\"compaction\",\"id\":\"same\"}\n{\"type\":\"message\",\"id\":\"same\",\n{\"type\":\"message\",\"id\":\"same\"").unwrap();
        drop(file);
        let layout = refresh_layout(dir.path(), "ids", layout).unwrap();
        assert_eq!(layout.message_count(), 5); // Invalid physical rows still count for paging.
        assert_eq!(
            find_message_position(dir.path(), "ids", &layout, "same").unwrap(),
            Some(2)
        );
        let selected =
            read_transcript_messages_with_layout(dir.path(), "ids", &layout, 2, Some(1)).unwrap();
        assert_eq!(selected.messages[0].blocks, record("same", "new").blocks);
        // Legacy offset-only layouts retain the same validity/latest-wins semantics.
        let legacy = TranscriptLayout {
            message_offsets: layout.message_offsets.clone(),
            file_len: layout.file_len,
            ..Default::default()
        };
        assert_eq!(
            find_message_position(dir.path(), "ids", &legacy, "same").unwrap(),
            Some(2)
        );
        append_message(dir.path(), "ids", "t", &record("same", "after torn tail")).unwrap();
        let layout = refresh_layout(dir.path(), "ids", layout).unwrap();
        assert_eq!(
            find_message_position(dir.path(), "ids", &layout, "same").unwrap(),
            Some(6)
        );
        let legacy = refresh_layout(dir.path(), "ids", legacy).unwrap();
        assert!(legacy.message_positions.is_none());
        assert_eq!(
            find_message_position(dir.path(), "ids", &legacy, "middle").unwrap(),
            Some(1)
        );
        assert_eq!(
            find_message_position(dir.path(), "ids", &legacy, "same").unwrap(),
            Some(6)
        );
    }

    #[test]
    fn message_position_warm_large_transcript_io() {
        let dir = tempdir().unwrap();
        let path = transcript_path(dir.path(), "large").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = BufWriter::new(File::create(&path).unwrap());
        let payload = "A".repeat(256 * 1024);
        let mut line_bytes = Vec::new();
        for index in 0..64 {
            let mut message = record(&format!("m{index}"), "");
            message.blocks = json!([{ "type": "image", "data": payload, "mimeType": "image/png" }]);
            let line = tagged("message", &message).unwrap() + "\n";
            line_bytes.push(line.len());
            file.write_all(line.as_bytes()).unwrap();
        }
        file.flush().unwrap();
        drop(file);
        LAYOUT_READ_IO.with(|io| io.set((0, 0)));
        let cold_started = std::time::Instant::now();
        let layout = refresh_layout(dir.path(), "large", TranscriptLayout::default()).unwrap();
        LAYOUT_READ_IO.with(|io| assert_eq!(io.get(), (64, line_bytes.iter().sum())));
        eprintln!(
            "cold layout: lines=64 bytes={} elapsed={:?}",
            layout.file_len,
            cold_started.elapsed()
        );
        let mut measured = Vec::new();
        for (id, expected) in [
            ("m0", Some(0)),
            ("m32", Some(32)),
            ("m63", Some(63)),
            ("missing", None),
        ] {
            LAYOUT_READ_IO.with(|io| io.set((0, 0)));
            let started = std::time::Instant::now();
            let warm = refresh_layout(dir.path(), "large", layout.clone()).unwrap();
            assert!(Arc::ptr_eq(
                layout.message_positions.as_ref().unwrap(),
                warm.message_positions.as_ref().unwrap()
            ));
            let position = find_message_position(dir.path(), "large", &warm, id).unwrap();
            assert_eq!(position, expected);
            if let Some(position) = position {
                let selected = read_transcript_messages_with_layout(
                    dir.path(),
                    "large",
                    &warm,
                    position,
                    Some(1),
                )
                .unwrap();
                assert_eq!(selected.messages[0].id, id);
                assert_eq!(
                    selected.messages[0].blocks[0]["data"].as_str().unwrap(),
                    payload
                );
            }
            let io = LAYOUT_READ_IO.with(|io| io.get());
            eprintln!(
                "warm {id}: lines={} bytes={} elapsed={:?}",
                io.0,
                io.1,
                started.elapsed()
            );
            measured.push((io, expected.map(|p| (1, line_bytes[p])).unwrap_or((0, 0))));
        }
        assert_eq!(
            measured
                .iter()
                .map(|(actual, _)| *actual)
                .collect::<Vec<_>>(),
            measured
                .iter()
                .map(|(_, expected)| *expected)
                .collect::<Vec<_>>()
        );
        // A duplicate append updates only the new suffix, never rescans old images.
        let appended = record("m0", "latest");
        append_message(dir.path(), "large", "t", &appended).unwrap();
        LAYOUT_READ_IO.with(|io| io.set((0, 0)));
        let updated = refresh_layout(dir.path(), "large", layout.clone()).unwrap();
        let expected_bytes = tagged("message", &appended).unwrap().len() + 1;
        LAYOUT_READ_IO.with(|io| assert_eq!(io.get(), (1, expected_bytes)));
        assert_eq!(
            find_message_position(dir.path(), "large", &updated, "m0").unwrap(),
            Some(64)
        );
        assert_eq!(
            layout.message_positions.as_ref().unwrap().get("m0"),
            Some(&0)
        );
        assert_eq!(updated.message_positions.as_ref().unwrap().len(), 64);
        eprintln!("append refresh: lines=1 bytes={expected_bytes}");

        // Shorter files rebuild both offsets and identities, even for direct callers.
        write_transcript(dir.path(), "large", "t", &[record("replacement", "small")]).unwrap();
        let updated = refresh_layout(dir.path(), "large", updated).unwrap();
        assert_eq!(
            find_message_position(dir.path(), "large", &updated, "m0").unwrap(),
            None
        );
        assert_eq!(
            find_message_position(dir.path(), "large", &updated, "replacement").unwrap(),
            Some(0)
        );
    }
    #[test]
    fn preview_accepts_opaque_details_without_retaining_payloads() {
        for details in [
            serde_json::json!(null),
            serde_json::json!(false),
            serde_json::json!(5),
            serde_json::json!(-5),
            serde_json::json!(2.5),
            serde_json::json!("opaque"),
            serde_json::json!(["opaque"]),
        ] {
            let raw = serde_json::json!({ "id":"c", "summary":"summary", "throughMessageId":"m", "tokensBefore":100, "createdAt":"t", "details":details });
            assert!(serde_json::from_value::<CompactionRecord>(raw.clone()).is_ok());
            let preview: CompactionPreview = serde_json::from_value(raw).unwrap();
            assert!(preview.details.is_none());
        }
    }

    #[test]
    fn pages_read_only_latest_payload_and_keep_all_display_marks() {
        let dir = tempfile::tempdir().unwrap();
        let msg = |id: &str, role: &str, text: &str| MessageRecord {
            id: id.into(),
            role: role.into(),
            blocks: serde_json::json!([{ "type": "text", "text": text }]),
            tool_name: None,
            is_error: false,
            created_at: "t0".into(),
            meta: None,
        };
        append_message(dir.path(), "paged", "t0", &msg("m1", "user", "hello")).unwrap();
        for generation in 1..=3 {
            append_compaction(dir.path(), "paged", "t0", &CompactionRecord {
                id: format!("c{generation}"), summary: format!("summary {generation}"),
                first_kept_message_id: Some("m1".into()), through_message_id: "m1".into(),
                tokens_before: 100, provider_id: None, model_id: None, created_at: "t1".into(),
                retained_tail: Some(serde_json::json!([{ "role": "user", "content": "x".repeat(100_000) }])),
                details: Some(serde_json::json!({ "generation": generation, "strategy": "recent_window",
                    "manual": true, "fallback": { "used": true }, "presentation": {"id": format!("slot{generation}"), "throughMessageId": "m1"},
                    "retainedUserMessages": ["y".repeat(100_000)] })),
                usage: Some(serde_json::json!({"input": 20})),
            }).unwrap();
        }
        // Malformed historical/tail records must not shadow the latest valid checkpoint.
        let path = transcript_path(dir.path(), "paged").unwrap();
        let mut file = OpenOptions::new().append(true).open(path).unwrap();
        writeln!(file, "{{\"type\":\"compaction\",\"id\":\"broken\"}}").unwrap();
        drop(file);
        let layout = refresh_layout(dir.path(), "paged", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.compaction_previews.len(), 3);
        for (_, preview) in &layout.compaction_previews {
            assert!(preview.retained_tail.is_none());
            assert!(preview.usage.is_none());
            assert!(preview
                .details
                .as_ref()
                .unwrap()
                .get("retainedUserMessages")
                .is_none());
            assert_eq!(preview.details.as_ref().unwrap()["manual"], true);
            assert_eq!(
                preview.details.as_ref().unwrap()["presentation"]["throughMessageId"],
                "m1"
            );
        }
        INDEXED_CHECKPOINT_READS.with(|count| count.set(0));
        let page =
            read_transcript_page_with_layout(dir.path(), "paged", &layout, 0, Some(1)).unwrap();
        assert_eq!(page.messages.len(), 1);
        assert_eq!(page.compactions.len(), 3);
        assert_eq!(page.compactions[0].summary, "summary 1");
        assert_eq!(
            page.compactions[0].details.as_ref().unwrap()["generation"],
            1
        );
        assert_eq!(
            page.compactions[0].details.as_ref().unwrap()["fallback"]["used"],
            true
        );
        assert!(page.compactions[0].retained_tail.is_none());
        assert!(page.compactions[2].retained_tail.is_some());
        assert!(page.compactions[2]
            .details
            .as_ref()
            .unwrap()
            .get("retainedUserMessages")
            .is_some());
        assert!(page.compactions[2].usage.is_some());
        assert_eq!(INDEXED_CHECKPOINT_READS.with(|count| count.get()), 1);
        let prefix =
            read_transcript_messages_with_layout(dir.path(), "paged", &layout, 0, Some(1)).unwrap();
        assert_eq!(prefix.messages.len(), 1);
        assert!(prefix.compactions.is_empty());
        assert_eq!(INDEXED_CHECKPOINT_READS.with(|count| count.get()), 1);
        let full =
            read_transcript_window_with_layout(dir.path(), "paged", &layout, 0, Some(1)).unwrap();
        assert!(full
            .compactions
            .iter()
            .all(|checkpoint| checkpoint.retained_tail.is_some()));
        assert_eq!(INDEXED_CHECKPOINT_READS.with(|count| count.get()), 5);
        // Incremental message appends must preserve the cached display records.
        append_message(dir.path(), "paged", "t0", &msg("m2", "user", "next")).unwrap();
        let refreshed = refresh_layout(dir.path(), "paged", layout).unwrap();
        assert_eq!(refreshed.compaction_previews.len(), 3);
        assert_eq!(refreshed.message_count(), 2);
        // Atomic rewrite invalidates offsets and previews together.
        write_transcript_with_compactions(dir.path(), "paged", "t0", &full.messages, &[]).unwrap();
        let rewritten = refresh_layout(dir.path(), "paged", refreshed).unwrap();
        assert!(rewritten.compaction_previews.is_empty());
        assert!(rewritten.compaction_offsets.is_empty());
    }

    #[test]
    fn append_after_torn_tail_terminates_the_torn_line_first() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        let path = dir.path().join("sessions").join("s1.jsonl");
        // Simulate a crash mid-append: a partial record without its newline.
        {
            let mut file = OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(br#"{"type":"message","id":"torn""#).unwrap();
        }
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "two"),
        )
        .unwrap();
        let read = read_transcript(dir.path(), "s1").unwrap();
        let ids: Vec<&str> = read.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["m1", "m2"],
            "the record after a torn tail must survive"
        );
    }

    #[test]
    fn indexed_reply_keeps_checkpoint_offsets_and_rejects_stale_or_duplicate_layouts() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let id = "indexed";
        let mut reply = record("m1", "partial");
        reply.role = "assistant".into();
        append_message(root, id, &reply.created_at, &reply).unwrap();
        append_compaction(root, id, &reply.created_at, &compaction()).unwrap();
        let mut layout = refresh_layout(root, id, Default::default()).unwrap();
        append_message(root, id, &reply.created_at, &record("m2", "keep")).unwrap();
        assert!(!replace_indexed_reply(root, id, &mut layout, &reply).unwrap());
        layout = refresh_layout(root, id, layout).unwrap();
        for text in ["longer final message", "x"] {
            reply.blocks = record("m1", text).blocks;
            assert!(replace_indexed_reply(root, id, &mut layout, &reply).unwrap());
            let cold = refresh_layout(root, id, Default::default()).unwrap();
            assert_eq!(layout.message_offsets, cold.message_offsets);
            assert_eq!(layout.compaction_offsets, cold.compaction_offsets);
            assert_eq!(
                layout.compaction_previews[0].0,
                cold.compaction_previews[0].0
            );

            assert_eq!(layout.file_len, cold.file_len);
            let rows = read_transcript_window_with_layout(root, id, &layout, 0, None).unwrap();
            assert_eq!(rows.messages[0].blocks, reply.blocks);
            assert_eq!(rows.messages[1].id, "m2");
            assert_eq!(rows.compactions[0].id, "compact-1");
        }
        append_message(root, id, &reply.created_at, &reply).unwrap();
        layout = refresh_layout(root, id, layout).unwrap();
        assert!(!replace_indexed_reply(root, id, &mut layout, &reply).unwrap());
    }

    fn record(id: &str, text: &str) -> MessageRecord {
        MessageRecord {
            id: id.into(),
            role: "user".into(),
            tool_name: None,
            is_error: false,
            blocks: json!([{ "type": "text", "text": text }]),
            meta: None,
            created_at: "2026-07-26T00:00:00.000Z".into(),
        }
    }

    fn compaction() -> CompactionRecord {
        CompactionRecord {
            id: "compact-1".into(),
            summary: "summary".into(),
            first_kept_message_id: Some("m1".into()),
            through_message_id: "m2".into(),
            tokens_before: 42_000,
            usage: Some(json!({ "input": 100, "output": 20 })),
            retained_tail: Some(json!([{ "role": "user", "content": "again", "timestamp": 1 }])),
            details: None,
            provider_id: Some("provider-1".into()),
            model_id: Some("model-1".into()),
            created_at: "2026-07-26T00:00:02Z".into(),
        }
    }

    #[test]
    fn layout_records_message_offsets_and_grows_incrementally() {
        let dir = tempdir().unwrap();
        for id in ["m1", "m2", "m3"] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, id)).unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 3);

        // An unchanged file reuses the cached layout without rescanning.
        let same = refresh_layout(dir.path(), "s1", layout.clone()).unwrap();
        assert_eq!(same.file_len, layout.file_len);
        assert_eq!(same.message_count(), 3);

        // A later append extends the same layout.
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m4", "m4"),
        )
        .unwrap();
        let grown = refresh_layout(dir.path(), "s1", same).unwrap();
        assert_eq!(grown.message_count(), 4);
        assert!(grown.file_len > layout.file_len);
        assert_eq!(&grown.message_offsets[..3], &layout.message_offsets[..3]);
    }

    #[test]
    fn layout_window_reads_only_the_requested_tail() {
        let dir = tempdir().unwrap();
        for index in 0..10 {
            append_message(
                dir.path(),
                "s1",
                "2026-07-26T00:00:00Z",
                &record(&format!("m{index}"), &format!("body {index}")),
            )
            .unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &layout, 7, Some(3)).unwrap();
        let ids: Vec<&str> = read.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m7", "m8", "m9"]);

        // The same window is produced by the sequential reader.
        let sequential = read_transcript_window(dir.path(), "s1", 7, Some(3)).unwrap();
        let sequential_ids: Vec<&str> = sequential.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, sequential_ids);
    }

    #[test]
    fn layout_window_always_returns_the_whole_compaction_chain() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();
        for id in ["m2", "m3"] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, id)).unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 3);
        // A tail window that excludes the compaction's neighbourhood still needs
        // the checkpoint chain, because the newest element drives model context.
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &layout, 2, Some(1)).unwrap();
        assert_eq!(read.messages.len(), 1);
        assert_eq!(read.messages[0].id, "m3");
        assert_eq!(read.compactions.len(), 1);
    }

    #[test]
    fn layout_is_rebuilt_after_a_shorter_rewrite() {
        let dir = tempdir().unwrap();
        for id in ["m1", "m2", "m3"] {
            append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record(id, id)).unwrap();
        }
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        write_transcript(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &[record("m1", "one")],
        )
        .unwrap();
        let rebuilt = refresh_layout(dir.path(), "s1", layout).unwrap();
        assert_eq!(rebuilt.message_count(), 1);
        let read =
            read_transcript_window_with_layout(dir.path(), "s1", &rebuilt, 0, Some(50)).unwrap();
        assert_eq!(read.messages.len(), 1);
        assert_eq!(read.messages[0].id, "m1");
    }

    #[test]
    fn reads_legacy_lines_whose_type_follows_their_blocks() {
        // Before the discriminator moved to the front, `tagged()` inserted it
        // into a sorted map, so it landed after `blocks` - whose entries carry a
        // nested `"type"` of their own. A reader that trusts the first match
        // classifies such a line as its first block and skips it.
        let dir = tempdir().unwrap();
        let path = transcript_path(dir.path(), "legacy").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let legacy_message = json!({
            "blocks": [{ "type": "text", "text": "kept" }],
            "createdAt": "2026-07-26T00:00:00Z",
            "id": "m1",
            "isError": false,
            "role": "user",
            "type": "message",
        });
        let legacy_header = json!({
            "createdAt": "2026-07-26T00:00:00Z",
            "schema": 1,
            "sessionId": "legacy",
            "type": "session",
        });
        fs::write(&path, format!("{legacy_header}\n{legacy_message}\n")).unwrap();

        assert_eq!(
            sniff_line_kind(&legacy_message.to_string()),
            Some("message")
        );
        let sequential = read_transcript(dir.path(), "legacy").unwrap();
        assert_eq!(sequential.len(), 1);
        assert_eq!(sequential[0].id, "m1");

        let layout = refresh_layout(dir.path(), "legacy", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 1);
        let windowed =
            read_transcript_window_with_layout(dir.path(), "legacy", &layout, 0, Some(10)).unwrap();
        assert_eq!(windowed.messages.len(), 1);
        assert_eq!(windowed.messages[0].id, "m1");

        // A line carrying no line-level discriminator is still rejected.
        assert_eq!(
            sniff_line_kind(&json!({ "blocks": [{ "type": "text" }] }).to_string()),
            None,
        );
    }

    #[test]
    fn nested_type_keys_never_decide_a_line_kind() {
        // Tool results and checkpoint details are open-ended JSON. A nested
        // object can carry its own `type` naming a line kind, and in the legacy
        // key order it appears before the real discriminator. Only the top-level
        // key may decide the line.
        let legacy_compaction = json!({
            "createdAt": "2026-07-26T00:00:00Z",
            "details": { "echo": { "type": "message" } },
            "id": "c1",
            "summary": "s",
            "throughMessageId": "m1",
            "tokensBefore": 1,
            "type": "compaction",
        });
        assert_eq!(
            sniff_line_kind(&legacy_compaction.to_string()),
            Some("compaction"),
        );

        // A nested `type` inside a tool payload does not turn a message into
        // something else, and an escaped one inside a string is inert.
        let message = json!({
            "type": "message",
            "id": "m1",
            "role": "tool",
            "blocks": [{ "type": "tool_call", "result": { "text": "{\"type\":\"session\"}" } }],
            "createdAt": "2026-07-26T00:00:00Z",
        });
        assert_eq!(sniff_line_kind(&message.to_string()), Some("message"));

        // An object with no top-level discriminator is not a transcript line,
        // however many nested ones it contains.
        assert_eq!(
            sniff_line_kind(&json!({ "blocks": [{ "type": "message" }] }).to_string()),
            None,
        );
        // Nor is a bare array, a truncated object, or a non-object.
        assert_eq!(sniff_line_kind("[{\"type\":\"message\"}]"), None);
        assert_eq!(sniff_line_kind("{\"type\":\"mess"), None);
        assert_eq!(sniff_line_kind("null"), None);
        // A line whose payload is bigger than any bounded prefix is still
        // classified from its real key.
        let huge = json!({
            "blocks": [{ "type": "text", "text": "x".repeat(200_000) }],
            "createdAt": "2026-07-26T00:00:00Z",
            "id": "m2",
            "isError": false,
            "role": "assistant",
            "type": "message",
        });
        assert_eq!(sniff_line_kind(&huge.to_string()), Some("message"));
    }

    #[test]
    fn sniffing_classifies_lines_without_full_parsing() {
        assert_eq!(
            sniff_line_kind(r#"{"type":"message","id":"m1"}"#),
            Some("message")
        );
        assert_eq!(
            sniff_line_kind(r#"{"schema":1,"type":"session"}"#),
            Some("session")
        );
        assert_eq!(
            sniff_line_kind(r#"{"type":"compaction","id":"c1"}"#),
            Some("compaction")
        );
        assert_eq!(sniff_line_kind(r#"{"type":"unknown"}"#), None);
        assert_eq!(sniff_line_kind("not json"), None);
    }

    #[test]
    fn rejects_unsafe_session_ids() {
        let dir = tempdir().unwrap();
        assert!(transcript_path(dir.path(), "../evil").is_err());
        assert!(transcript_path(dir.path(), "a/b").is_err());
        assert!(transcript_path(dir.path(), "").is_err());
        assert!(transcript_path(dir.path(), "0b0e9a52-1_ok").is_ok());
    }

    #[test]
    fn append_creates_header_then_lines() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "hi"),
        )
        .unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "again"),
        )
        .unwrap();

        let raw = fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), 3);
        let header: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(header["type"], "session");
        assert_eq!(header["schema"], TRANSCRIPT_SCHEMA);
        assert_eq!(header["sessionId"], "s1");

        let loaded = read_transcript(dir.path(), "s1").unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].id, "m1");
        assert_eq!(loaded[1].id, "m2");
    }

    #[test]
    fn read_skips_torn_tail_and_unknown_lines() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "ok"),
        )
        .unwrap();
        let path = transcript_path(dir.path(), "s1").unwrap();
        let mut raw = fs::read_to_string(&path).unwrap();
        raw.push_str("{\"type\":\"future-kind\",\"x\":1}\n");
        raw.push_str("{\"type\":\"message\",\"id\":\"torn"); // crash mid-append
        fs::write(&path, raw).unwrap();

        let loaded = read_transcript(dir.path(), "s1").unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "m1");
    }

    #[test]
    fn window_read_keeps_only_requested_messages_but_returns_checkpoints() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "two"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m3", "three"),
        )
        .unwrap();

        let window = read_transcript_window(dir.path(), "s1", 1, Some(1)).unwrap();
        assert_eq!(
            window
                .messages
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>(),
            vec!["m2"]
        );
        assert_eq!(window.compactions.len(), 1);
    }

    #[test]
    fn compaction_roundtrips_without_hiding_messages() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "hi"),
        )
        .unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "again"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();

        assert_eq!(read_transcript(dir.path(), "s1").unwrap().len(), 2);
        let restored = read_compactions(dir.path(), "s1").unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].id, "compact-1");
        assert_eq!(restored[0].through_message_id, "m2");
        assert_eq!(restored[0].tokens_before, 42_000);
    }

    #[test]
    fn every_appended_compaction_survives_a_reload() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m1", "one"),
        )
        .unwrap();
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &compaction()).unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("m2", "two"),
        )
        .unwrap();
        let second = CompactionRecord {
            id: "compact-2".into(),
            summary: "later summary".into(),
            first_kept_message_id: Some("m2".into()),
            ..compaction()
        };
        append_compaction(dir.path(), "s1", "2026-07-26T00:00:00Z", &second).unwrap();

        // One transcript row per compaction needs the whole chain, in order.
        let restored = read_compactions(dir.path(), "s1").unwrap();
        assert_eq!(
            restored.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["compact-1", "compact-2"]
        );
    }

    #[test]
    fn missing_file_is_empty_transcript() {
        let dir = tempdir().unwrap();
        assert!(read_transcript(dir.path(), "nope").unwrap().is_empty());
        assert!(read_revision(dir.path(), "nope", "u1", 1)
            .unwrap()
            .is_none());
    }

    #[test]
    fn write_transcript_replaces_content() {
        let dir = tempdir().unwrap();
        append_message(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &record("old", "gone"),
        )
        .unwrap();
        write_transcript(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &[record("a", "one"), record("b", "two")],
        )
        .unwrap();

        let loaded = read_transcript(dir.path(), "s1").unwrap();
        assert_eq!(
            loaded.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        let raw = fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
        assert!(raw.starts_with("{\""));
        assert!(!raw.contains("gone"));
        assert!(!transcript_path(dir.path(), "s1")
            .unwrap()
            .with_extension("jsonl.tmp")
            .exists());
    }

    #[test]
    fn rewrite_preserves_the_whole_compaction_chain() {
        let dir = tempdir().unwrap();
        let second = CompactionRecord {
            id: "compact-2".into(),
            summary: "later summary".into(),
            ..compaction()
        };
        write_transcript_with_compactions(
            dir.path(),
            "s1",
            "2026-07-26T00:00:00Z",
            &[record("m1", "one"), record("m2", "two")],
            &[compaction(), second],
        )
        .unwrap();

        assert_eq!(read_transcript(dir.path(), "s1").unwrap().len(), 2);
        assert_eq!(
            read_compactions(dir.path(), "s1")
                .unwrap()
                .iter()
                .map(|r| r.summary.as_str())
                .collect::<Vec<_>>(),
            vec!["summary", "later summary"]
        );
    }

    #[test]
    fn revisions_roundtrip_by_root_and_index() {
        let dir = tempdir().unwrap();
        let rev = |i: i64, text: &str| RevisionRecord {
            turns: Default::default(),
            root_user_id: "u1".into(),
            revision_index: i,
            created_at: "2026-07-26T00:00:00Z".into(),
            messages: vec![record("m", text)],
        };
        append_revision(dir.path(), "s1", &rev(1, "first")).unwrap();
        append_revision(dir.path(), "s1", &rev(2, "second")).unwrap();

        let found = read_revision(dir.path(), "s1", "u1", 2).unwrap().unwrap();
        assert_eq!(found.messages[0].blocks[0]["text"], "second");
        assert!(read_revision(dir.path(), "s1", "u9", 1).unwrap().is_none());
        assert!(read_revision(dir.path(), "s1", "u1", 3).unwrap().is_none());
    }

    #[test]
    fn replacing_revision_drops_older_snapshots_for_that_key() {
        let dir = tempdir().unwrap();
        let rev = |i: i64, text: &str| RevisionRecord {
            turns: Default::default(),
            root_user_id: "u1".into(),
            revision_index: i,
            created_at: "2026-07-26T00:00:00Z".into(),
            messages: vec![record("m", text)],
        };
        append_revision(dir.path(), "s1", &rev(1, "old-1")).unwrap();
        append_revision(dir.path(), "s1", &rev(2, "other")).unwrap();
        append_revision(dir.path(), "s1", &rev(1, "old-2")).unwrap();
        replace_revision(dir.path(), "s1", &rev(1, "latest")).unwrap();

        let path = revisions_path(dir.path(), "s1").unwrap();
        assert_eq!(fs::read_to_string(path).unwrap().lines().count(), 2);
        let found = read_revision(dir.path(), "s1", "u1", 1).unwrap().unwrap();
        assert_eq!(found.messages[0].blocks[0]["text"], "latest");
        assert_eq!(
            read_revision(dir.path(), "s1", "u1", 2)
                .unwrap()
                .unwrap()
                .messages[0]
                .blocks[0]["text"],
            "other",
        );
    }

    #[test]
    fn remove_is_idempotent_and_clears_both_files() {
        let dir = tempdir().unwrap();
        append_message(dir.path(), "s1", "2026-07-26T00:00:00Z", &record("m1", "x")).unwrap();
        append_revision(
            dir.path(),
            "s1",
            &RevisionRecord {
                root_user_id: "u1".into(),
                revision_index: 1,
                created_at: "2026-07-26T00:00:00Z".into(),
                messages: vec![record("m", "x")],
                turns: Default::default(),
            },
        )
        .unwrap();

        remove_session_files(dir.path(), "s1");
        assert!(!transcript_path(dir.path(), "s1").unwrap().exists());
        assert!(!revisions_path(dir.path(), "s1").unwrap().exists());
        remove_session_files(dir.path(), "s1");
    }
    #[test]
    fn cold_context_reads_latest_checkpoint_and_containing_request_only() {
        let dir = tempdir().unwrap();
        let created = "2026-10-27T00:00:00Z";
        let user = |id: &str| record(id, "full user content");
        append_message(dir.path(), "cold", created, &user("old")).unwrap();
        append_message(dir.path(), "cold", created, &user("boundary")).unwrap();
        let cp = CompactionRecord {
            id: "cp".into(),
            provider_id: None,
            model_id: None,
            created_at: created.into(),
            summary: "preserved summary".into(),
            first_kept_message_id: Some("boundary".into()),
            through_message_id: "boundary".into(),
            tokens_before: 100000,
            usage: None,
            retained_tail: Some(serde_json::json!([{ "role": "user", "content": "kept" }])),
            details: Some(serde_json::json!({ "retainedTailShape": "recent_window" })),
        };
        append_compaction(dir.path(), "cold", created, &cp).unwrap();
        append_message(dir.path(), "cold", created, &user("after")).unwrap();
        let layout = refresh_layout(dir.path(), "cold", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.latest_compaction_id(), Some(cp.id.as_str()));
        let read = read_context_with_layout(dir.path(), "cold", &layout).unwrap();
        assert_eq!(
            read.messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["boundary", "after"]
        );
        assert_eq!(read.compactions.len(), 1);
        assert_eq!(read.compactions[0].retained_tail, cp.retained_tail);
        // Missing summary boundary must fall back to full messages, never a fabricated tail.
        let mut invalid = cp.clone();
        invalid.id = "invalid".into();
        invalid.through_message_id = "missing".into();
        append_compaction(dir.path(), "cold", created, &invalid).unwrap();
        let layout = refresh_layout(dir.path(), "cold", layout).unwrap();
        let read = read_context_with_layout(dir.path(), "cold", &layout).unwrap();
        assert_eq!(read.messages.len(), 3);
    }

    #[test]
    fn cold_context_charges_messages_and_only_the_restored_checkpoint() {
        let dir = tempdir().unwrap();
        let created = "2026-07-26T00:00:00Z";
        let append = |message| append_message(dir.path(), "long", created, &message).unwrap();
        append(record("m1", "request"));
        let mut answer = record("m2", "answer");
        answer.role = "assistant".into();
        append(answer);
        let mut cp = compaction();
        append_compaction(dir.path(), "long", created, &cp).unwrap();
        cp.id = "latest".into();
        append_compaction(dir.path(), "long", created, &cp).unwrap();
        append(record("m3", "continue"));
        let layout = refresh_layout(dir.path(), "long", TranscriptLayout::default()).unwrap();
        let archived = layout.compaction_offsets[1] - layout.compaction_offsets[0];
        let active = layout.file_len - layout.message_offsets[0] - archived;
        let restore = |limit| read_context_with_budget(dir.path(), "long", &layout, limit);
        assert!(restore(0).err().unwrap().is::<ContextWindowTooLarge>());
        let read = restore(active).unwrap();
        assert_eq!(read.messages.len(), 3);
        assert_eq!(read.compactions.len(), 1);
        assert_eq!(read.compactions[0].id, "latest");
        assert!(restore(active - 1)
            .err()
            .unwrap()
            .is::<ContextWindowTooLarge>());
    }

    #[test]
    fn cold_context_without_checkpoint_keeps_full_messages_and_empty_is_valid() {
        let dir = tempdir().unwrap();
        let empty =
            read_context_with_layout(dir.path(), "empty", &TranscriptLayout::default()).unwrap();
        assert!(empty.messages.is_empty());
        assert!(empty.compactions.is_empty());
        let created = "2026-10-27T00:00:00Z";
        let message = record("u", &"x".repeat(10000));
        append_message(dir.path(), "full", created, &message).unwrap();
        let layout = refresh_layout(dir.path(), "full", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.latest_compaction_id(), None);
        // Exercise the source budget without allocating a huge fixture.
        let mut oversized = layout.clone();
        oversized.file_len += MAX_CONTEXT_SOURCE_BYTES;
        let err = read_context_with_layout(dir.path(), "full", &oversized)
            .err()
            .unwrap();
        assert!(err.is::<ContextWindowTooLarge>());
        let read = read_context_with_layout(dir.path(), "full", &layout).unwrap();
        assert_eq!(read.messages[0].blocks, message.blocks);
    }

    #[test]
    fn source_byte_budget_uses_offsets_including_checkpoint_gaps_without_io() {
        let layout = TranscriptLayout {
            message_offsets: vec![100, 200, 10_000, 10_100],
            compaction_offsets: vec![300, 10_200],
            file_len: 20_000,
            ..Default::default()
        };
        assert_eq!(layout.message_source_bytes(0, 2), 9_900);
        assert_eq!(layout.message_source_bytes(2, 4), 10_000);
        assert_eq!(layout.message_source_bytes(2, usize::MAX), 10_000);
        assert_eq!(layout.message_source_bytes(4, 4), 0);
        assert_eq!(layout.message_source_bytes(usize::MAX, 0), 0);
        assert_eq!(TranscriptLayout::default().message_source_bytes(0, 1), 0);
    }

    #[test]
    fn message_range_removal_copies_survivors_and_moves_the_index() {
        let dir = tempdir().unwrap();
        let created = "2026-07-26T00:00:00Z";
        for id in ["m1", "m2", "m3", "m4"] {
            append_message(dir.path(), "s1", created, &record(id, id)).unwrap();
        }
        // The checkpoint anchors on the record the test deletes below.
        append_compaction(dir.path(), "s1", created, &compaction()).unwrap();
        let layout = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        assert_eq!(layout.message_count(), 4);
        let before = fs::read_to_string(transcript_path(dir.path(), "s1").unwrap()).unwrap();
        let line_for = |id: &str| -> String {
            before
                .lines()
                .find(|line| line.starts_with(&format!("{{\"type\":\"message\",\"id\":\"{id}\"")))
                .unwrap()
                .to_string()
        };
        let header = before.lines().next().unwrap().to_string();
        let expected = vec![header, line_for("m1"), line_for("m3"), line_for("m4")];

        let rewrite = remove_message_range(dir.path(), "s1", &layout, 1, 2).unwrap();

        assert_eq!(rewrite.dropped_compactions, 1);
        assert_eq!(
            fs::read_to_string(transcript_path(dir.path(), "s1").unwrap())
                .unwrap()
                .lines()
                .collect::<Vec<_>>(),
            expected.iter().map(String::as_str).collect::<Vec<_>>()
        );
        let after = rewrite.layout;
        let fresh = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        assert_eq!(after.message_offsets, fresh.message_offsets);
        assert_eq!(after.compaction_offsets, fresh.compaction_offsets);
        assert_eq!(after.request_boundaries, fresh.request_boundaries);
        assert_eq!(after.file_len, fresh.file_len);
        assert_eq!(after.message_count(), 3);
        assert!(find_message_position(dir.path(), "s1", &after, "m2")
            .unwrap()
            .is_none());
        assert_eq!(
            find_message_position(dir.path(), "s1", &after, "m3").unwrap(),
            Some(1)
        );
    }

    #[test]
    fn message_range_removal_fails_closed_on_a_stale_layout() {
        let dir = tempdir().unwrap();
        let created = "2026-07-26T00:00:00Z";
        append_message(dir.path(), "s1", created, &record("m1", "one")).unwrap();
        append_message(dir.path(), "s1", created, &record("m2", "two")).unwrap();
        let stale = refresh_layout(dir.path(), "s1", TranscriptLayout::default()).unwrap();
        // An append the layout does not describe must never be silently dropped.
        append_message(dir.path(), "s1", created, &record("m3", "three")).unwrap();
        let before = fs::read(transcript_path(dir.path(), "s1").unwrap()).unwrap();

        let error = remove_message_range(dir.path(), "s1", &stale, 0, 1)
            .unwrap_err()
            .to_string();

        assert!(error.contains("does not describe"), "{error}");
        assert_eq!(
            fs::read(transcript_path(dir.path(), "s1").unwrap()).unwrap(),
            before
        );
        assert!(!transcript_path(dir.path(), "s1")
            .unwrap()
            .with_extension("jsonl.tmp")
            .exists());
    }
}
