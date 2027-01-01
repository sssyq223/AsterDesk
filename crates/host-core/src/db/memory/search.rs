use super::*;
use std::collections::HashMap;

// Reserve the upper band for all-term hits, even when a common term has
// almost zero IDF. Use the same coverage weight as lexical matching.
const COVERAGE_WEIGHT: f64 = 0.70;

#[derive(Debug, Clone, PartialEq, Eq)]
enum QueryUnit {
    Ascii(String),
    Cjk(String),
    Other(String),
}

/// Curated bidirectional bilingual alias groups for common AsterDesk terms.
/// Exact lexical matches always outrank alias expansions (0.60x weight).
const BILINGUAL_ALIASES: &[&[&str]] = &[
    &["worktree", "工作树"],
    &["branch", "分支"],
    &["memory", "记忆"],
    &["reminder", "提醒"],
    &["plugin", "插件"],
    &["theme", "主题"],
    &["wallpaper", "壁纸"],
    &["shortcut", "keybinding", "快捷键"],
    &["permission", "权限"],
    &["compaction", "压缩"],
    &["session", "会话"],
    &["mouse", "cursor", "鼠标", "光标"],
    &["background", "后台"],
    &["foreground", "前台"],
    &["sidebar", "侧边栏"],
    &["cua", "computer-use"],
    &["assistant", "助手", "助理"],
    &["notification", "toast", "通知", "提示"],
    &["migration", "迁移"],
    &["preference", "偏好", "习惯"],
    &["concise", "brief", "简洁", "精简"],
    &["summary", "摘要", "总结"],
    &["schedule", "calendar", "日程", "排期", "定时"],
    &["profile", "画像", "个人资料"],
    &["travel", "trip", "出差", "差旅", "旅行"],
    &["meeting", "会议", "开会"],
    &["voice", "speech", "语音", "朗读"],
    &["language", "locale", "语言"],
    &["timezone", "时区"],
];

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF // Hiragana & Katakana
            | 0x3400..=0x4DBF // CJK Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
    )
}

/// Parse up to 16 whitespace chunks into script-separated lexical units while
/// preserving the existing input bound and literal (non-FTS-operator) semantics.
fn parse_query_units(query: &str) -> Vec<QueryUnit> {
    let mut units = Vec::new();
    let mut push_unique = |unit: QueryUnit| {
        if !units.contains(&unit) {
            units.push(unit);
        }
    };

    for raw in query.split_whitespace().take(16) {
        let mut chars = raw.chars().peekable();
        while let Some(&ch) = chars.peek() {
            if ch.is_ascii_alphanumeric() {
                let mut buf = String::new();
                while let Some(&c) = chars.peek() {
                    if c.is_ascii_alphanumeric() {
                        buf.push(c.to_ascii_lowercase());
                        chars.next();
                    } else {
                        break;
                    }
                }
                if !buf.is_empty() {
                    push_unique(QueryUnit::Ascii(buf));
                }
            } else if is_cjk(ch) {
                let mut buf = String::new();
                while let Some(&c) = chars.peek() {
                    if is_cjk(c) {
                        buf.push(c);
                        chars.next();
                    } else {
                        break;
                    }
                }
                if !buf.is_empty() {
                    push_unique(QueryUnit::Cjk(buf));
                }
            } else if ch.is_alphanumeric() {
                let mut buf = String::new();
                while let Some(&c) = chars.peek() {
                    if c.is_alphanumeric() && !c.is_ascii_alphanumeric() && !is_cjk(c) {
                        buf.extend(c.to_lowercase());
                        chars.next();
                    } else {
                        break;
                    }
                }
                if !buf.is_empty() {
                    push_unique(QueryUnit::Other(buf));
                }
            } else {
                chars.next();
            }
        }
    }
    units
}

fn cjk_bigrams(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() < 2 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(chars.len() - 1);
    for pair in chars.windows(2) {
        let mut s = String::with_capacity(8);
        s.push(pair[0]);
        s.push(pair[1]);
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

fn ascii_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            current.push(ch.to_ascii_lowercase());
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn alias_expansions(unit: &QueryUnit) -> Vec<QueryUnit> {
    let mut out = Vec::new();
    let needle = match unit {
        QueryUnit::Ascii(s) | QueryUnit::Cjk(s) | QueryUnit::Other(s) => s.as_str(),
    };
    for group in BILINGUAL_ALIASES {
        let matched = group.iter().any(|&alias| {
            alias == needle
                || (matches!(unit, QueryUnit::Cjk(_))
                    && alias.chars().all(is_cjk)
                    && alias.chars().count() >= 2
                    && needle.contains(alias))
        });
        if !matched {
            continue;
        }
        for &alias in *group {
            if alias == needle {
                continue;
            }
            for expanded in parse_query_units(alias) {
                if &expanded != unit && !out.contains(&expanded) {
                    out.push(expanded);
                }
            }
        }
    }
    out
}

struct IndexedFields {
    title_lower: String,
    topic_lower: String,
    tag_lower: String,
    content_lower: String,
    title_words: Vec<String>,
    topic_words: Vec<String>,
    tag_words: Vec<String>,
    content_words: Vec<String>,
}

impl IndexedFields {
    fn from_record(record: &MemoryRecord) -> Self {
        let title_lower = record.title.to_lowercase();
        let topic_lower = record.topic_key.as_deref().unwrap_or("").to_lowercase();
        let tag_lower = record.project_tag.as_deref().unwrap_or("").to_lowercase();
        let content_lower = record.content.to_lowercase();
        Self {
            title_words: ascii_words(&title_lower),
            topic_words: ascii_words(&topic_lower),
            tag_words: ascii_words(&tag_lower),
            content_words: ascii_words(&content_lower),
            title_lower,
            topic_lower,
            tag_lower,
            content_lower,
        }
    }

    fn weighted_fields(&self) -> [(&str, &[String], f64); 4] {
        [
            (&self.title_lower, &self.title_words, 2.5),
            (&self.topic_lower, &self.topic_words, 2.2),
            (&self.tag_lower, &self.tag_words, 2.0),
            (&self.content_lower, &self.content_words, 1.0),
        ]
    }
}

fn match_ascii_in_words(term: &str, words: &[String]) -> f64 {
    if words.iter().any(|w| w == term) {
        return 1.0;
    }
    if term.len() >= 4 && words.iter().any(|w| w.starts_with(term)) {
        return 0.85;
    }
    0.0
}

/// Score a single query unit directly against a record. Returns `(score, matched_needle)`.
fn score_unit_direct(fields: &IndexedFields, unit: &QueryUnit) -> (f64, Option<String>) {
    match unit {
        QueryUnit::Ascii(term) => {
            let mut best = 0.0_f64;
            for (_, words, weight) in fields.weighted_fields() {
                let hit = match_ascii_in_words(term, words);
                if hit > 0.0 {
                    best = best.max(hit * weight);
                }
            }
            if best > 0.0 {
                (best, Some(term.clone()))
            } else {
                (0.0, None)
            }
        }
        QueryUnit::Cjk(run) => {
            let mut exact = 0.0_f64;
            for (text, _, weight) in fields.weighted_fields() {
                if text.contains(run.as_str()) {
                    exact = exact.max(weight);
                }
            }
            if exact > 0.0 {
                return (exact, Some(run.clone()));
            }
            let bigrams = cjk_bigrams(run);
            if bigrams.len() < 2 {
                return (0.0, None);
            }
            let mut matched_count = 0usize;
            let mut weighted_sum = 0.0_f64;
            let mut first_hit: Option<String> = None;
            for bg in &bigrams {
                let mut bg_weight = 0.0_f64;
                for (text, _, weight) in fields.weighted_fields() {
                    if text.contains(bg.as_str()) {
                        bg_weight = bg_weight.max(weight);
                    }
                }
                if bg_weight > 0.0 {
                    matched_count += 1;
                    weighted_sum += bg_weight;
                    if first_hit.is_none() {
                        first_hit = Some(bg.clone());
                    }
                }
            }
            let coverage = matched_count as f64 / bigrams.len() as f64;
            let passes = (bigrams.len() == 2 && matched_count >= 1)
                || (matched_count >= 2 && (bigrams.len() <= 4 || coverage >= 0.25));
            if passes {
                let avg_weight = weighted_sum / matched_count as f64;
                let soft_scale = if matched_count == 1 {
                    0.35
                } else {
                    0.45 + 0.45 * coverage
                };
                (avg_weight * soft_scale, first_hit)
            } else {
                (0.0, None)
            }
        }
        QueryUnit::Other(term) => {
            let mut best = 0.0_f64;
            for (text, _, weight) in fields.weighted_fields() {
                if text.contains(term.as_str()) {
                    best = best.max(weight);
                }
            }
            if best > 0.0 {
                (best, Some(term.clone()))
            } else {
                (0.0, None)
            }
        }
    }
}

struct ScoredCandidate {
    record: MemoryRecord,
    matched_units: usize,
    quality: f64,
    needle: String,
}

fn score_record(
    record: &MemoryRecord,
    units: &[QueryUnit],
    require_all_direct: bool,
    allow_aliases: bool,
) -> Option<ScoredCandidate> {
    if units.is_empty() {
        return None;
    }
    let fields = IndexedFields::from_record(record);
    let mut matched_units = 0usize;
    let mut total_score = 0.0_f64;
    let mut best_needle: Option<String> = None;

    for unit in units {
        let (mut score, mut needle) = score_unit_direct(&fields, unit);
        if score == 0.0 && allow_aliases {
            for alias in alias_expansions(unit) {
                let (alias_score, alias_needle) = score_unit_direct(&fields, &alias);
                let scaled = alias_score * 0.60;
                if scaled > score {
                    score = scaled;
                    needle = alias_needle;
                }
            }
        }
        if score > 0.0 {
            matched_units += 1;
            total_score += score;
            if best_needle.is_none() {
                best_needle = needle;
            }
        } else if require_all_direct {
            return None;
        }
    }

    if matched_units == 0 {
        return None;
    }
    // Normalize quality into (0.0, 1.0]: unit coverage dominates, field weight breaks ties.
    let coverage = matched_units as f64 / units.len() as f64;
    let avg_unit_strength = (total_score / matched_units as f64 / 2.5).clamp(0.0, 1.0);
    let quality =
        (coverage * COVERAGE_WEIGHT + avg_unit_strength * (1.0 - COVERAGE_WEIGHT)).clamp(0.05, 1.0);
    Some(ScoredCandidate {
        record: record.clone(),
        matched_units,
        quality,
        needle: best_needle.unwrap_or_default(),
    })
}

fn build_snippet(content: &str, needle: &str, budget_chars: usize) -> String {
    let chars: Vec<char> = content.chars().collect();
    if chars.len() <= budget_chars {
        return content.to_string();
    }
    let lower_content = content.to_lowercase();
    let lower_needle = needle.to_lowercase();
    let start_char = if !lower_needle.is_empty() {
        lower_content
            .find(&lower_needle)
            .map(|byte_idx| lower_content[..byte_idx].chars().count())
            .unwrap_or(0)
            .saturating_sub(budget_chars / 3)
    } else {
        0
    };
    let end_char = (start_char + budget_chars).min(chars.len());
    let slice: String = chars[start_char..end_char].iter().collect();
    format!(
        "{}{}{}",
        if start_char > 0 { "…" } else { "" },
        slice.trim(),
        if end_char < chars.len() { "…" } else { "" }
    )
}

impl Database {
    /// Execute the shared full-text + CJK/mixed-script lexical engine with a
    /// caller-authorized SQL scope. Scope clauses are internal constants;
    /// never pass model-provided SQL.
    pub(super) fn search_memory_index(
        &self,
        query: &str,
        scope_clause: &str,
        scope: &str,
        scope_key: &str,
        date: &str,
        limit: usize,
    ) -> Result<Vec<MemorySearchResult>> {
        let query = query.trim();
        if query.is_empty() {
            return Err(anyhow!("memory search query must not be blank"));
        }
        // Model queries are literal terms, not executable FTS expressions. Keep
        // the existing 16-token bound; discard tokenless terms and duplicate weight.
        let mut fts_terms = Vec::new();
        for raw in query.split_whitespace().take(16) {
            let term = raw.replace('"', "");
            if !term.chars().any(char::is_alphanumeric) {
                continue;
            }
            let term = format!("\"{term}\"");
            if !fts_terms
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(&term))
            {
                fts_terms.push(term);
            }
        }
        if fts_terms.is_empty() {
            return Ok(Vec::new());
        }
        let limit_usize = limit.clamp(1, MAX_MEMORY_RESULTS);
        let limit_i64 = limit_usize as i64;
        let fts_sql = format!(
            "SELECT m.id, m.scope, m.scope_key, m.title, m.content, m.kind, m.source,
                    m.confidence, m.pinned, m.created_at, m.updated_at, m.accessed_at,
                    m.deleted_at, m.revision, m.topic_key, m.status, m.project_tag,
                    m.profile_section, bm25(memory_records_fts),
                    snippet(memory_records_fts, -1, '', '', '…', 24)
             FROM memory_records_fts
             JOIN memory_records m ON m.rowid = memory_records_fts.rowid
             WHERE memory_records_fts MATCH ?1 AND m.deleted_at IS NULL AND {scope_clause}
               AND (?4='' OR (m.scope='daily' AND json_extract(CASE WHEN json_valid(m.scope_key) THEN m.scope_key ELSE '[]' END, '$[1]')=?4))
             ORDER BY bm25(memory_records_fts), m.pinned DESC, m.updated_at DESC
             LIMIT ?5"
        );
        let mut fts_stmt = self.conn.prepare(&fts_sql)?;
        let mut run_fts = |fts_query: &str| -> Result<Vec<MemorySearchResult>> {
            let rows = fts_stmt.query_map(
                params![fts_query, scope, scope_key, date, limit_i64],
                |row| {
                    // FTS5 negates BM25: a more negative score is a stronger hit.
                    let score: f64 = row.get(18)?;
                    let strength = (-score).max(0.0);
                    Ok(MemorySearchResult {
                        memory: memory_from_row_at(row, 0)?,
                        score,
                        recall_relevance: strength / (1.0 + strength),
                        snippet: row.get(19)?,
                    })
                },
            )?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };

        // Stage 1: Exact FTS5 conjunction preserves fast ASCII search and strict AND semantics.
        let mut strict_fts = run_fts(&fts_terms.join(" AND "))?;
        for hit in &mut strict_fts {
            hit.recall_relevance = COVERAGE_WEIGHT + (1.0 - COVERAGE_WEIGHT) * hit.recall_relevance;
        }
        if strict_fts.len() >= limit_usize {
            return Ok(strict_fts);
        }

        // Load authorized records under the EXACT SAME scope, date, and deletion predicates.
        let units = parse_query_units(query);
        if units.is_empty() {
            return Ok(strict_fts);
        }
        let authorized_records =
            self.load_authorized_search_candidates(scope_clause, scope, scope_key, date)?;

        let mut seen: std::collections::HashSet<String> =
            strict_fts.iter().map(|h| h.memory.id.clone()).collect();

        // Stage 2: Strict all-unit lexical match (handles unspaced CJK, 2-char CJK,
        // mixed CJK+English like `CUA抢鼠标`, and hyphenated/slashed topic keys).
        for hit in rank_lexical_candidates(&authorized_records, &units, true, false, limit_usize) {
            if seen.insert(hit.memory.id.clone()) {
                strict_fts.push(hit);
                if strict_fts.len() >= limit_usize {
                    return Ok(strict_fts);
                }
            }
        }
        if !strict_fts.is_empty() {
            return Ok(strict_fts);
        }

        // Stage 3: Relaxed partial fallback — combine FTS5 OR (when multi-term) with
        // partial lexical + bilingual alias matching over the exact same authorized set.
        let mut merged = if fts_terms.len() > 1 {
            run_fts(&fts_terms.join(" OR "))?
        } else {
            Vec::new()
        };
        let positions: HashMap<_, _> = merged
            .iter()
            .enumerate()
            .map(|(i, hit)| (hit.memory.id.clone(), i))
            .collect();
        for hit in rank_lexical_candidates(&authorized_records, &units, false, true, limit_usize) {
            if let Some(&i) = positions.get(&hit.memory.id) {
                let strength = &mut merged[i].recall_relevance;
                *strength += (1.0 - *strength) * hit.recall_relevance;
            } else {
                merged.push(hit);
            }
        }
        for mut hit in merged {
            hit.recall_relevance *= COVERAGE_WEIGHT;
            if seen.insert(hit.memory.id.clone()) {
                strict_fts.push(hit);
                if strict_fts.len() >= limit_usize {
                    break;
                }
            }
        }
        strict_fts.truncate(limit_usize);
        Ok(strict_fts)
    }

    fn load_authorized_search_candidates(
        &self,
        scope_clause: &str,
        scope: &str,
        scope_key: &str,
        date: &str,
    ) -> Result<Vec<MemoryRecord>> {
        let sql = format!(
            "SELECT m.id, m.scope, m.scope_key, m.title, m.content, m.kind, m.source,
                    m.confidence, m.pinned, m.created_at, m.updated_at, m.accessed_at,
                    m.deleted_at, m.revision, m.topic_key, m.status, m.project_tag,
                    m.profile_section
             FROM memory_records m
             WHERE m.deleted_at IS NULL AND {scope_clause}
               AND (?4='' OR (m.scope='daily' AND json_extract(CASE WHEN json_valid(m.scope_key) THEN m.scope_key ELSE '[]' END, '$[1]')=?4))
             ORDER BY m.pinned DESC, m.updated_at DESC, m.id
             LIMIT 2000"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params![scope, scope, scope_key, date], |row| {
            memory_from_row_at(row, 0)
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

/// Match a single text body against a user/model query using verbatim match first,
/// then script-separated multi-term CJK/ASCII matching, then bilingual aliases.
/// Returns `(score, matched_needle)` when all query units match.
pub(crate) fn text_matches_lexical_query(text: &str, query: &str) -> Option<(f64, String)> {
    let query = query.trim();
    if query.is_empty() || text.trim().is_empty() {
        return None;
    }
    let text_lower = text.to_lowercase();
    let query_lower = query.to_lowercase();
    if text_lower.contains(&query_lower) {
        return Some((2.0, query.to_string()));
    }
    let units = parse_query_units(query);
    if units.is_empty() {
        return None;
    }
    let fields = IndexedFields {
        title_lower: String::new(),
        topic_lower: String::new(),
        tag_lower: String::new(),
        title_words: Vec::new(),
        topic_words: Vec::new(),
        tag_words: Vec::new(),
        content_words: ascii_words(&text_lower),
        content_lower: text_lower,
    };
    let mut direct_needle: Option<String> = None;
    let mut all_direct = true;
    for unit in &units {
        let (score, needle) = score_unit_direct(&fields, unit);
        if score > 0.0 {
            if direct_needle.is_none() {
                direct_needle = needle;
            }
        } else {
            all_direct = false;
            break;
        }
    }
    if all_direct {
        return Some((1.5, direct_needle.unwrap_or_else(|| query.to_string())));
    }
    let mut alias_needle: Option<String> = None;
    for unit in &units {
        let (mut score, mut needle) = score_unit_direct(&fields, unit);
        if score == 0.0 {
            for alias in alias_expansions(unit) {
                let (alias_score, candidate_needle) = score_unit_direct(&fields, &alias);
                if alias_score * 0.60 > score {
                    score = alias_score * 0.60;
                    needle = candidate_needle;
                }
            }
        }
        if score == 0.0 {
            return None;
        }
        if alias_needle.is_none() {
            alias_needle = needle;
        }
    }
    Some((0.9, alias_needle.unwrap_or_else(|| query.to_string())))
}

/// Filter and rank an already-filtered list of memory records for the Memory
/// Management UI search box using the same CJK/mixed-script lexical engine and
/// bilingual alias rules as agent `memory_search` / `memory_recall`.
pub(crate) fn filter_and_rank_memory_records(
    records: Vec<MemoryRecord>,
    query: &str,
) -> Vec<MemoryRecord> {
    let query = query.trim();
    if query.is_empty() {
        return records;
    }
    let units = parse_query_units(query);
    if units.is_empty() {
        let lower = query.to_lowercase();
        return records
            .into_iter()
            .filter(|m| {
                m.title.to_lowercase().contains(&lower)
                    || m.content.to_lowercase().contains(&lower)
                    || m.topic_key
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&lower)
                    || m.project_tag
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&lower)
            })
            .collect();
    }
    let strict = rank_lexical_candidates(&records, &units, true, false, records.len());
    if !strict.is_empty() {
        return strict.into_iter().map(|r| r.memory).collect();
    }
    rank_lexical_candidates(&records, &units, false, true, records.len())
        .into_iter()
        .map(|r| r.memory)
        .collect()
}

/// Check whether a candidate's title/content matches a UI search query using
/// the same lexical + bilingual alias rules.
pub(crate) fn candidate_matches_query(candidate: &MemoryCandidate, query: &str) -> bool {
    let query = query.trim();
    if query.is_empty() {
        return true;
    }
    let units = parse_query_units(query);
    if units.is_empty() {
        let lower = query.to_lowercase();
        return candidate.title.to_lowercase().contains(&lower)
            || candidate.content.to_lowercase().contains(&lower);
    }
    let synthetic = MemoryRecord {
        id: candidate.id.clone(),
        scope: candidate.scope.clone(),
        scope_key: candidate.scope_key.clone(),
        title: candidate.title.clone(),
        content: candidate.content.clone(),
        kind: candidate.kind.clone(),
        source: candidate.source.clone(),
        confidence: candidate.confidence,
        pinned: false,
        created_at: candidate.created_at,
        updated_at: candidate.updated_at,
        accessed_at: candidate.updated_at,
        deleted_at: None,
        revision: 1,
        topic_key: None,
        status: "active".into(),
        project_tag: None,
        profile_section: None,
    };
    score_record(&synthetic, &units, false, true).is_some()
}

fn rank_lexical_candidates(
    records: &[MemoryRecord],
    units: &[QueryUnit],
    require_all_direct: bool,
    allow_aliases: bool,
    limit: usize,
) -> Vec<MemorySearchResult> {
    let mut scored: Vec<ScoredCandidate> = records
        .iter()
        .filter_map(|record| score_record(record, units, require_all_direct, allow_aliases))
        .collect();
    scored.sort_by(|a, b| {
        b.matched_units
            .cmp(&a.matched_units)
            .then_with(|| {
                b.quality
                    .partial_cmp(&a.quality)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.record.pinned.cmp(&a.record.pinned))
            .then_with(|| b.record.updated_at.cmp(&a.record.updated_at))
            .then_with(|| a.record.id.cmp(&b.record.id))
    });
    scored
        .into_iter()
        .take(limit)
        .map(|candidate| {
            // Preserve the historical lexical search score, not a BM25 value.
            let score = -((1.0 - candidate.quality) * 2.0);
            let snippet = build_snippet(&candidate.record.content, &candidate.needle, 120);
            MemorySearchResult {
                memory: candidate.record,
                recall_relevance: candidate.quality,
                score,
                snippet,
            }
        })
        .collect()
}
