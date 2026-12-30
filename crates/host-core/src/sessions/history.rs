//! Canonical history loading and bounded UI pages. SideAsk projection is enabled
//! only by the display entry point; all cursors remain physical transcript offsets.

use super::*;

/// UI history only. A SideAsk child displays its first owned turn and every
/// subsequent row, while its inherited snapshot stays available to model readers.
pub fn get_session_for_display(
    db: &Database,
    id: &str,
    options: SessionReadOptions,
) -> Result<Option<SessionDetail>> {
    get_session_read(db, id, options, false, true)
}

/// Read one strictly bounded page.
///
/// `None` means the `messageAround` anchor does not exist, matching the legacy
/// message window contract. Rows are decided newest first while the serialized
/// allowance lasts, so neither the page nor a single row can grow unbounded.
fn strict_history_read(
    db: &Database,
    id: &str,
    options: &SessionReadOptions,
    layout: &transcripts::TranscriptLayout,
    history_start: usize,
    project_requests: bool,
) -> Result<Option<StrictHistoryRead>> {
    let total = layout.message_count();
    let boundaries = &layout.request_boundaries[layout
        .request_boundaries
        .partition_point(|(at, _)| *at < history_start)..];
    let limit = options
        .message_limit
        .unwrap_or(0)
        .clamp(0, STRICT_HISTORY_MAX_MESSAGE_LIMIT) as usize;
    let limit = options
        .history_record_budget
        .map_or(limit, |budget| limit.min(budget as usize))
        .max(1);
    let before = if let Some(message_id) = options.message_around.as_deref() {
        let Some(position) =
            transcripts::find_message_position(db.data_dir(), id, layout, message_id)?
        else {
            return Ok(None);
        };
        (position + limit / 2 + 1).min(total)
    } else {
        options
            .message_before
            .map(|value| (value.max(0) as usize).min(total))
            .unwrap_or(total)
    };
    let before = before.max(history_start);
    let start = before.saturating_sub(limit).max(history_start);

    let budget = options
        .history_byte_budget
        .unwrap_or(STRICT_HISTORY_DEFAULT_BYTE_BUDGET)
        .clamp(
            STRICT_HISTORY_MIN_BYTE_BUDGET,
            STRICT_HISTORY_MAX_BYTE_BUDGET,
        ) as usize;
    // The envelope and summary are fixed overhead; what remains is shared by
    // rows and anchors. Anchors are reserved up front so a page made of one
    // huge turn always has room to report the request that opened it.
    let working = budget
        .saturating_sub(STRICT_ENVELOPE_RESERVE)
        .max(STRICT_MIN_ROW_BYTES);
    let anchor_reserve = (working / 4).clamp(STRICT_MIN_ANCHOR_BYTES, STRICT_MAX_ANCHOR_BYTES);
    let row_budget = working.saturating_sub(anchor_reserve);
    let row_cap = (row_budget / 4).clamp(STRICT_MIN_ROW_BYTES, STRICT_MAX_ROW_BYTES);

    // Resolve turn ownership from the SQLite index for the requests this window
    // can reach, and fall back to the request id for older sessions.
    let anchor_for_position = |position: usize| {
        if project_requests {
            // Leading child rows have no visible request yet. Never attribute
            // them to a future request or expose that request's turn metrics.
            boundaries
                .partition_point(|(at, _)| *at <= position)
                .checked_sub(1)
        } else {
            request_anchor(boundaries, position)
        }
    };
    let mut anchor_indexes: Vec<usize> = Vec::new();
    for position in start..before {
        if let Some(anchor) = anchor_for_position(position) {
            if anchor_indexes.last().copied() != Some(anchor) {
                anchor_indexes.push(anchor);
            }
        }
    }
    let anchor_ids = anchor_indexes
        .iter()
        .map(|index| boundaries[*index].1.clone())
        .collect::<Vec<_>>();
    let persisted = persisted_turn_ids(db, id, &anchor_ids)?;
    let turn_for_anchor = |index: usize| -> String {
        let anchor_id = &boundaries[index].1;
        persisted
            .get(anchor_id)
            .cloned()
            .unwrap_or_else(|| anchor_id.clone())
    };

    let mut messages: Vec<(usize, UiMessage)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    // Physical progress cursor: every consumed line moves it, so duplicates,
    // invalid lines and an exhausted budget all advance the next older page.
    let mut cursor = before;
    let mut used = 0usize;
    if let Some(mut reader) = transcripts::MessageLineReader::open(db.data_dir(), id)? {
        for position in (start..before).rev() {
            cursor = position;
            let Some(record) = reader.message_at(layout, position)? else {
                continue;
            };
            // Newest valid write wins inside the page; an older rewrite of the
            // same id is not re-sent.
            if !seen.insert(record.id.clone()) {
                continue;
            }
            if !messages.is_empty() && used + STRICT_MIN_ROW_BYTES > row_budget {
                break;
            }
            let anchor = anchor_for_position(position);
            let turn_id = anchor.map(&turn_for_anchor);
            let remaining = row_budget.saturating_sub(used).max(STRICT_MIN_ROW_BYTES);
            let (message, size) =
                strict_history_message(record, remaining.min(row_cap), turn_id, options);
            used = used.saturating_add(size);
            messages.push((position, message));
            if used >= row_budget {
                break;
            }
        }
    }
    messages.reverse();
    let oldest = messages.first().map_or(cursor, |(position, _)| *position);

    // Group the user requests that open the turns covered by this page. The
    // grouping only walks the request index, so a long turn is never rescanned.
    let mut groups: Vec<(String, usize, usize)> = Vec::new();
    let mut group_anchors: Vec<usize> = Vec::new();
    if before > oldest && !boundaries.is_empty() {
        let first = boundaries
            .partition_point(|(at, _)| *at <= oldest)
            .saturating_sub(1);
        let end = boundaries.partition_point(|(at, _)| *at < before);
        // Canonical readers keep their imported-prefix fallback to the first
        // request. A display page before its first local request has no group.
        let end = if project_requests { end } else { end.max(1) };
        for index in first..end {
            let turn_id = turn_for_anchor(index);
            let turn_end = boundaries.get(index + 1).map_or(total, |(at, _)| *at);
            match groups.last_mut() {
                Some(group) if group.0 == turn_id => group.2 = turn_end,
                _ => {
                    groups.push((turn_id, boundaries[index].0, turn_end));
                    group_anchors.push(index);
                }
            }
        }
    }

    // Anchors share what the rows left over, so the whole response stays inside
    // one budget. At least one anchor fits whenever a turn is covered at all.
    let anchor_total = working.saturating_sub(used);
    let per_anchor = (anchor_total / groups.len().max(1))
        .clamp(STRICT_MIN_ANCHOR_BYTES, STRICT_MAX_ANCHOR_BYTES);
    let mut anchor_used = 0usize;
    let mut turns = Vec::with_capacity(groups.len());
    let mut anchor_reader = transcripts::MessageLineReader::open(db.data_dir(), id)?;
    for ((turn_id, request_position, turn_end), anchor_index) in
        groups.into_iter().zip(group_anchors)
    {
        let partial_before = request_position < oldest;
        let partial_after = turn_end > before;
        let totals = layout.turn_metrics(request_position, turn_end);
        let request = if anchor_used + STRICT_MIN_ANCHOR_BYTES <= anchor_total {
            let target = per_anchor.min(anchor_total - anchor_used);
            let record = match anchor_reader.as_mut() {
                Some(reader) => reader.message_at(layout, boundaries[anchor_index].0)?,
                None => None,
            };
            record.map(|record| {
                let (message, size) = strict_history_message(
                    record,
                    target.max(STRICT_MIN_ANCHOR_BYTES),
                    Some(turn_id.clone()),
                    options,
                );
                anchor_used = anchor_used.saturating_add(size);
                message
            })
        } else {
            None
        };
        turns.push(HistoryTurn {
            turn_id,
            request,
            partial_before,
            partial_after,
            steps: totals.as_ref().map(|t| t.steps),
            duration_ms: totals.as_ref().and_then(|t| t.duration_ms),
            tool_actions: totals.map(|t| t.tool_actions),
        });
    }

    Ok(Some(StrictHistoryRead {
        messages: messages.into_iter().map(|(_, message)| message).collect(),
        turns,
        message_start: oldest as i64,
        message_end: before as i64,
        has_more_before: oldest > history_start,
        has_more_after: before < total,
    }))
}

pub(super) fn get_session_read(
    db: &Database,
    id: &str,
    options: SessionReadOptions,
    context_only: bool,
    display_only: bool,
) -> Result<Option<SessionDetail>> {
    let summary = get_session_summary(db, id)?;
    let Some(summary) = summary else {
        return Ok(None);
    };

    // Only the UI history entry point projects SideAsk snapshots. Model restore,
    // mutation and fork consumers continue reading the complete canonical history.
    let display_start = if display_only && summary.side_ask_parent.is_some() {
        let layout = session_layout(db, id)?;
        Some(side_ask_boundary::display_start(db, id, &layout)?)
    } else {
        None
    };
    let history_start = display_start.unwrap_or(0);
    if let (Some(start), Some(anchor)) = (display_start, options.message_around.as_deref()) {
        let layout = session_layout(db, id)?;
        if !transcripts::find_message_position(db.data_dir(), id, &layout, anchor)?
            .is_some_and(|position| position >= start)
        {
            return Ok(None);
        }
    }
    let mut strict_messages: Option<Vec<UiMessage>> = None;
    let mut history_turns: Vec<HistoryTurn> = Vec::new();
    let (records, compactions, message_start, has_more_before, message_end, has_more_after) =
        if context_only {
            let layout = session_layout(db, id)?;
            let read = transcripts::read_context_with_layout(db.data_dir(), id, &layout)?;
            (
                dedupe_records(read.messages),
                read.compactions,
                None,
                None,
                None,
                None,
            )
        } else if options.strict_history {
            let layout = session_layout(db, id)?;
            let Some(page) = strict_history_read(
                db,
                id,
                &options,
                &layout,
                history_start,
                display_start.is_some(),
            )?
            else {
                return Ok(None);
            };
            // A strict page carries no checkpoint payload: the viewer only needs
            // the rows and anchors, and old compaction bodies are the largest
            // values in a long transcript.
            history_turns = page.turns;
            strict_messages = Some(page.messages);
            (
                Vec::new(),
                Vec::new(),
                Some(page.message_start),
                Some(page.has_more_before),
                Some(page.message_end),
                Some(page.has_more_after),
            )
        } else if options.conversation_limit.is_some_and(|limit| limit > 0) {
            let layout = session_layout_for_read(db, id, !options.folded_tool_details)?;
            let (start, end) = conversation_window(db, id, &layout, &options, history_start)?;
            let read = transcripts::read_transcript_page_with_layout(
                db.data_dir(),
                id,
                &layout,
                start,
                Some(end.saturating_sub(start)),
            )?;
            (
                dedupe_records(read.messages),
                read.compactions,
                Some(start as i64),
                Some(start > history_start),
                Some(end as i64),
                Some(end < layout.message_count()),
            )
        } else if let Some(raw_limit) = options.message_limit.filter(|limit| *limit > 0) {
            let limit = raw_limit.min(1_000) as usize;
            // Window coordinates are physical transcript lines, so they must be
            // clamped against the file layout rather than against `last_seq`.
            // The index counter is a deduplicated logical count: a retried
            // append leaves two lines with one id, and mixing the two spaces
            // silently dropped the newest messages of a long session.
            let layout = session_layout(db, id)?;
            let total = layout.message_count();
            let before = if let Some(message_id) = options.message_around.as_deref() {
                let Some(position) =
                    transcripts::find_message_position(db.data_dir(), id, &layout, message_id)?
                else {
                    return Ok(None);
                };
                (position + limit / 2 + 1).min(total)
            } else {
                match options.message_before {
                    Some(value) => (value.max(0) as usize).min(total),
                    None => total,
                }
            };
            let before = before.max(history_start);
            let mut start = before.saturating_sub(limit).max(history_start);
            let read = transcripts::read_transcript_page_with_layout(
                db.data_dir(),
                id,
                &layout,
                start,
                Some(before.saturating_sub(start)),
            )?;
            let mut messages = read.messages;
            // The page size is a minimum for the first/latest page and for
            // every older page. Extend its start backwards until the first
            // top-level user/system row is present, so one logical turn is
            // never split across two renderer pages. A single long turn may
            // therefore exceed `message_limit`, which is preferable to
            // publishing partial elapsed/step aggregates.
            if options.message_around.is_none() {
                while start > history_start && !page_starts_turn_boundary(&messages) {
                    let prefix_start = start.saturating_sub(limit).max(history_start);
                    let prefix = transcripts::read_transcript_messages_with_layout(
                        db.data_dir(),
                        id,
                        &layout,
                        prefix_start,
                        Some(start.saturating_sub(prefix_start)),
                    )?;
                    if prefix.messages.is_empty() {
                        break;
                    }
                    let mut combined = prefix.messages;
                    combined.extend(messages);
                    messages = combined;
                    start = prefix_start;
                }
            }
            (
                dedupe_records(messages),
                read.compactions,
                Some(start as i64),
                Some(start > history_start),
                Some(before as i64),
                Some(before < total),
            )
        } else if let Some(start) = display_start {
            let layout = session_layout(db, id)?;
            let read = transcripts::read_transcript_page_with_layout(
                db.data_dir(),
                id,
                &layout,
                start,
                None,
            )?;
            (
                dedupe_records(read.messages),
                read.compactions,
                Some(start as i64),
                Some(false),
                Some(layout.message_count() as i64),
                Some(false),
            )
        } else {
            let read = transcripts::read_transcript_with_compactions(db.data_dir(), id)?;
            (
                dedupe_records(read.messages),
                read.compactions,
                None,
                None,
                None,
                None,
            )
        };
    // Content comes from the transcript file; SQLite only indexes it. A
    // renderer window may additionally request a display cap so a single
    // pasted or tool-produced multi-megabyte message never crosses the UI IPC
    // boundary. The uncapped path remains lossless for model reconstruction.
    // A strict page is already projected under its byte budget.
    let messages: Vec<UiMessage> = match strict_messages {
        Some(messages) => messages,
        None => records
            .into_iter()
            .map(|record| record_to_ui_with_options(record, &options))
            .collect(),
    };
    let parent_call_id = options.message_around.as_deref().and_then(|target| {
        messages
            .iter()
            .find(|message| message.id == target)
            .and_then(|message| message.parent_tool_call_id.as_deref())
    });
    let mut navigation_parent = match parent_call_id {
        Some(call_id) => {
            transcripts::read_tool_call(db.data_dir(), id, &session_layout(db, id)?, call_id)?
                .map(|record| record_to_ui_with_options(record, &options))
        }
        None => None,
    };
    // Recover an interrupted append/cleanup pair without resurrecting a completed slot.
    let mut progress = compaction_progress::read(db, id)?;
    if progress.as_ref().is_some_and(|progress| {
        compactions.iter().any(|record| {
            record
                .details
                .as_ref()
                .and_then(|d| d.get("presentation"))
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
                == Some(progress.id.as_str())
        })
    }) {
        compaction_progress::clear(db, id)?;
        progress = None;
    }
    let compactions = if let Some(start) = display_start {
        let layout = session_layout(db, id)?;
        if let Some(parent) = navigation_parent.as_ref() {
            if !transcripts::find_message_position(db.data_dir(), id, &layout, &parent.id)?
                .is_some_and(|position| position >= start)
            {
                navigation_parent = None;
            }
        }
        let mut visible = Vec::new();
        for checkpoint in compactions {
            if transcripts::find_message_position(
                db.data_dir(),
                id,
                &layout,
                &checkpoint.through_message_id,
            )?
            .is_some_and(|position| position >= start)
            {
                visible.push(checkpoint);
            }
        }
        visible
    } else {
        compactions
    };
    let detail = SessionDetail {
        compaction_progress: progress,
        summary,
        navigation_parent,
        message_start,
        message_end,
        has_more_after,
        has_more_before,
        messages,
        compaction: compactions.last().cloned(),
        compactions,
        history_turns,
    };
    if options.strict_history && !context_only {
        let budget = options
            .history_byte_budget
            .unwrap_or(STRICT_HISTORY_DEFAULT_BYTE_BUDGET)
            .clamp(
                STRICT_HISTORY_MIN_BYTE_BUDGET,
                STRICT_HISTORY_MAX_BYTE_BUDGET,
            ) as usize;
        return fit_strict_detail(detail, budget).map(Some);
    }
    Ok(Some(detail))
}
