use super::{rpc_err, JsonRpcError};
use crate::db::Database;
use serde_json::Value;

const KEY: &str = "sidebar.preferences.v1";

fn invalid() -> JsonRpcError {
    rpc_err(1002, "Invalid sidebar preferences", "INVALID_PARAMS")
}

fn valid_sort(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("recent" | "created" | "oldest" | "name" | "manual")
    )
}

fn valid_metadata(value: &Value, project: bool) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    fields.iter().all(|(key, value)| match key.as_str() {
        "pinned" | "archived" => value.is_boolean(),
        "collapsed" if project => value.is_boolean(),
        "manualTitle" if !project => value.is_boolean(),
        "autoArchived" if !project => value.as_bool() == Some(true),
        "autoArchiveExemptThrough" if !project => value
            .as_i64()
            .is_some_and(|n| (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&n)),
        "order" => value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991),
        "name" if project => value.as_str().is_some_and(|s| s.chars().count() <= 80),
        "sideAskParent" if !project => value.as_object().is_some_and(|parent| {
            ["sessionId", "messageId"].iter().all(|key| {
                parent
                    .get(*key)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            }) && parent.iter().all(|(key, value)| {
                let limit = match key.as_str() {
                    "sessionId" | "messageId" => 200,
                    "question" => 4000,
                    "displayQuestion" | "selectedText" => 1000,
                    "title" => 240,
                    "selectedTextOccurrence" => {
                        return value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
                            && parent
                                .get("selectedText")
                                .and_then(Value::as_str)
                                .is_some_and(|text| !text.trim().is_empty());
                    }
                    _ => return false,
                };
                value.as_str().is_some_and(|s| s.chars().count() <= limit)
            })
        }),
        _ => false,
    })
}

#[test]
fn side_ask_metadata_accepts_only_safe_source_occurrences() {
    let mut meta = serde_json::json!({"sideAskParent": {
        "sessionId": "parent", "messageId": "answer", "selectedText": "fragment"
    }});
    assert!(valid_metadata(&meta, false));
    for index in [0, 1, 9_007_199_254_740_991_u64] {
        meta["sideAskParent"]["selectedTextOccurrence"] = index.into();
        assert!(valid_metadata(&meta, false));
    }
    for invalid in serde_json::json!([-1, 1.5, "1", null, 9_007_199_254_740_992_u64])
        .as_array()
        .unwrap()
    {
        meta["sideAskParent"]["selectedTextOccurrence"] = invalid.clone();
        assert!(!valid_metadata(&meta, false));
    }
    meta["sideAskParent"]["selectedTextOccurrence"] = 1.into();
    meta["sideAskParent"]["selectedText"] = " ".into();
    assert!(!valid_metadata(&meta, false));
    meta["sideAskParent"]
        .as_object_mut()
        .unwrap()
        .remove("selectedText");
    assert!(!valid_metadata(&meta, false));
}

fn validate(value: &Value) -> Result<(), JsonRpcError> {
    let root = value.as_object().ok_or_else(invalid)?;
    if root.len() != 6 || value.to_string().len() > 8 * 1024 * 1024 {
        return Err(invalid());
    }
    for (field, project) in [("sessionMeta", false), ("projectMeta", true)] {
        let entries = root
            .get(field)
            .and_then(Value::as_object)
            .ok_or_else(invalid)?;
        if !entries.iter().all(|(key, meta)| {
            !key.is_empty() && key.len() <= 32768 && valid_metadata(meta, project)
        }) {
            return Err(invalid());
        }
    }
    let view = root
        .get("sessionView")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    let paths = root
        .get("openProjectPaths")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let recents = root
        .get("recentProjects")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    for recent in recents {
        let fields = recent.as_object().ok_or_else(invalid)?;
        if !recent["path"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 32768)
            || !recent["name"].is_string()
            || !recent["openedAt"]
                .as_f64()
                .is_some_and(|n| n.is_finite() && n >= 0.0)
            || !fields.iter().all(|(key, value)| match key.as_str() {
                "path" | "name" | "branch" | "color" => value.is_string(),
                "openedAt" => value.is_number(),
                "pinned" => value.is_boolean(),
                _ => false,
            })
        {
            return Err(invalid());
        }
    }
    if !valid_sort(&value["projectSort"])
        || view.len() != 2
        || !valid_sort(&value["sessionView"]["sort"])
        || !value["sessionView"]["archived"].is_boolean()
        || !paths.iter().all(|p| {
            p.as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= 32768)
        })
    {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn load(db: &Database, legacy: Value) -> Result<Value, JsonRpcError> {
    if let Some(saved) = db.get_setting(KEY).map_err(internal)? {
        return Ok(saved);
    }
    validate(&legacy)?;
    db.set_setting(KEY, &legacy).map_err(internal)?;
    Ok(legacy)
}

pub(super) fn save(db: &Database, patch: Value) -> Result<Value, JsonRpcError> {
    let fields = patch.as_object().ok_or_else(invalid)?;
    let mut saved = db.get_setting(KEY).map_err(internal)?.ok_or_else(|| {
        rpc_err(
            1002,
            "Load sidebar preferences before saving",
            "INVALID_PARAMS",
        )
    })?;
    for (key, value) in fields {
        match key.as_str() {
            "sessionMeta" | "projectMeta" => {
                let changes = value.as_object().ok_or_else(invalid)?;
                let entries = saved[key].as_object_mut().ok_or_else(invalid)?;
                for (id, meta) in changes {
                    if meta.is_null() {
                        entries.remove(id);
                    } else {
                        entries.insert(id.clone(), meta.clone());
                    }
                }
            }
            "projectSort" | "sessionView" | "openProjectPaths" | "recentProjects" => {
                saved[key] = value.clone()
            }
            _ => return Err(invalid()),
        }
    }
    validate(&saved)?;
    db.set_setting(KEY, &saved).map_err(internal)?;
    Ok(saved)
}

fn internal(error: anyhow::Error) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

/// Called with the host RPC lock held; preserve all unrelated sidebar fields.
pub(super) fn archive_session(db: &Database, input: &Value) -> Result<Value, JsonRpcError> {
    let fields = input.as_object().ok_or_else(invalid)?;
    if fields
        .keys()
        .any(|key| !matches!(key.as_str(), "sessionId" | "archived" | "skipPinned"))
    {
        return Err(invalid());
    }
    let id = input["sessionId"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(invalid)?;
    let archived = input["archived"].as_bool().ok_or_else(invalid)?;
    let skip_pinned = match input.get("skipPinned") {
        Some(value) => value.as_bool().ok_or_else(invalid)?,
        None => false,
    };
    if crate::sessions::get_session_summary(db, id)
        .map_err(internal)?
        .is_none()
    {
        return Err(rpc_err(1007, "session not found", "NOT_FOUND"));
    }
    if crate::sessions::session_has_running_turn(db, id).map_err(internal)? {
        return Err(rpc_err(1008, "session is running", "CONFLICT"));
    }
    let pending: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM turn_queue WHERE session_id = ?1)
         OR EXISTS(SELECT 1 FROM plan_approvals WHERE session_id = ?1
           AND (status = 'pending' OR execution_state IN ('queued', 'running')))",
            [id],
            |row| row.get(0),
        )
        .map_err(|error| internal(error.into()))?;
    if pending {
        return Err(rpc_err(1008, "session has pending work", "CONFLICT"));
    }
    let mut saved = db.get_setting(KEY).map_err(internal)?.ok_or_else(invalid)?;
    let entries = saved["sessionMeta"].as_object_mut().ok_or_else(invalid)?;
    let meta = entries
        .entry(id.to_string())
        .or_insert_with(|| serde_json::json!({}));
    let fields = meta.as_object_mut().ok_or_else(invalid)?;
    if archived && skip_pinned && fields.get("pinned").and_then(Value::as_bool) == Some(true) {
        return Ok(
            serde_json::json!({ "sessionId": id, "archived": fields.get("archived").and_then(Value::as_bool).unwrap_or(false), "skipped": "pinned" }),
        );
    }
    fields.insert("archived".into(), Value::Bool(archived));
    validate(&saved)?;
    db.set_setting(KEY, &saved).map_err(internal)?;
    Ok(serde_json::json!({ "sessionId": id, "archived": archived }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn legacy() -> Value {
        json!({"sessionMeta":{"one":{"pinned":true}},"projectMeta":{"D:/project":{"name":"Project"}},
            "projectSort":"recent","sessionView":{"sort":"recent","archived":false},"openProjectPaths":["D:/project"],
            "recentProjects":[{"path":"D:/project","name":"Project","openedAt":123}]})
    }

    #[test]
    fn auto_archive_metadata_round_trips_through_database_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pi.sqlite");
        let db = Database::open(&file).unwrap();
        let original = load(&db, legacy()).unwrap();
        let archived =
            json!({"archived": true, "autoArchived": true, "order": 3, "manualTitle": true});
        save(&db, json!({"sessionMeta": {"old": archived}})).unwrap();
        drop(db);
        let db = Database::open(&file).unwrap();
        let saved = load(&db, legacy()).unwrap();
        assert_eq!(saved["sessionMeta"]["old"], archived);
        assert_eq!(saved["sessionMeta"]["one"], original["sessionMeta"]["one"]);
        assert_eq!(saved["projectMeta"], original["projectMeta"]);
        let restored = json!({"archived": false, "autoArchiveExemptThrough": 1_798_761_600_000_i64, "order": 3, "manualTitle": true});
        save(&db, json!({"sessionMeta": {"old": restored}})).unwrap();
        drop(db);
        let db = Database::open(&file).unwrap();
        assert_eq!(load(&db, legacy()).unwrap()["sessionMeta"]["old"], restored);
    }

    #[test]
    fn auto_archive_metadata_rejects_invalid_types_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let original = load(&db, legacy()).unwrap();
        for meta in [
            json!({"autoArchived": false}),
            json!({"autoArchived": "true"}),
            json!({"autoArchiveExemptThrough": "123"}),
            json!({"autoArchiveExemptThrough": 1.5}),
            json!({"autoArchiveExemptThrough": 9_007_199_254_740_992_i64}),
            json!({"autoArchiveExemptThrough": -9_007_199_254_740_992_i64}),
        ] {
            assert!(save(&db, json!({"sessionMeta": {"old": meta}})).is_err());
            assert_eq!(load(&db, legacy()).unwrap(), original);
        }
        assert!(save(
            &db,
            json!({"projectMeta": {"project": {"autoArchived": true}}})
        )
        .is_err());
        assert!(save(
            &db,
            json!({"projectMeta": {"project": {"autoArchiveExemptThrough": 123}}})
        )
        .is_err());
        assert_eq!(load(&db, legacy()).unwrap(), original);
    }

    #[test]
    fn archive_preserves_transcript_metadata_and_can_restore_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pi.sqlite");
        let db = Database::open(&file).unwrap();
        let session = crate::sessions::create_session(&db, None, None, None, None, None).unwrap();
        let id = session.id;
        load(&db, legacy()).unwrap();
        save(
            &db,
            serde_json::json!({"sessionMeta": {&id: {"manualTitle":true,"order":3}}}),
        )
        .unwrap();
        let before = serde_json::to_value(crate::sessions::get_session(&db, &id).unwrap()).unwrap();
        archive_session(&db, &serde_json::json!({"sessionId":id,"archived":true})).unwrap();
        assert_eq!(
            serde_json::to_value(crate::sessions::get_session(&db, &id).unwrap()).unwrap(),
            before
        );
        drop(db);
        let db = Database::open(&file).unwrap();
        let saved = load(&db, legacy()).unwrap();
        assert_eq!(saved["sessionMeta"][&id]["archived"], true);
        assert_eq!(saved["sessionMeta"][&id]["manualTitle"], true);
        assert_eq!(saved["sessionMeta"][&id]["order"], 3);
        assert_eq!(saved["sessionMeta"]["one"], legacy()["sessionMeta"]["one"]);
        archive_session(&db, &serde_json::json!({"sessionId":id,"archived":false})).unwrap();
        assert_eq!(
            load(&db, legacy()).unwrap()["sessionMeta"][&id]["archived"],
            false
        );
    }

    #[test]
    fn automatic_archive_preserves_pinned_and_rejects_busy_unknown_and_malformed_targets() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let id = crate::sessions::create_session(&db, None, None, None, None, None)
            .unwrap()
            .id;
        load(&db, legacy()).unwrap();
        save(
            &db,
            serde_json::json!({"sessionMeta": {&id: {"pinned":true}}}),
        )
        .unwrap();
        let skipped = archive_session(
            &db,
            &serde_json::json!({"sessionId":id,"archived":true,"skipPinned":true}),
        )
        .unwrap();
        assert_eq!(skipped["skipped"], "pinned");
        assert_eq!(skipped["archived"], false);
        let turn = crate::sessions::begin_turn(&db, &id, None, None).unwrap();
        let before = load(&db, legacy()).unwrap();
        assert!(
            archive_session(&db, &serde_json::json!({"sessionId":id,"archived":true})).is_err()
        );
        assert!(archive_session(
            &db,
            &serde_json::json!({"sessionId":"missing","archived":true})
        )
        .is_err());
        assert!(
            archive_session(&db, &serde_json::json!({"sessionId":id,"archived":"true"})).is_err()
        );
        assert!(archive_session(
            &db,
            &serde_json::json!({"sessionId":id,"archived":true,"skipPinned":"yes"})
        )
        .is_err());
        assert_eq!(load(&db, legacy()).unwrap(), before);
        crate::sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        assert!(archive_session(&db, &serde_json::json!({"sessionId":id,"archived":true})).is_ok());
    }

    #[test]
    fn archive_rejects_a_durable_queued_prompt_without_mutating_sidebar() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let id = crate::sessions::create_session(&db, None, None, None, None, None)
            .unwrap()
            .id;
        load(&db, legacy()).unwrap();
        crate::turn_queue::push(
            &db,
            crate::turn_queue::QueuedTurnInput {
                id: None,
                session_id: id.clone(),
                principal: "fixture".into(),
                idempotency_key: None,
                input_hash: "fixture".into(),
                content: "queued".into(),
                session_message_id: None,
                attachments: None,
                permission_mode: "ask".into(),
            },
        )
        .unwrap();
        assert!(
            archive_session(&db, &serde_json::json!({"sessionId":id,"archived":true})).is_err()
        );
        assert_eq!(load(&db, legacy()).unwrap(), legacy());
    }

    #[test]
    fn migration_and_edits_survive_reopen_without_restoring_stale_pins() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pi.sqlite");
        {
            let db = Database::open(&file).unwrap();
            assert_eq!(load(&db, legacy()).unwrap(), legacy());
            save(
                &db,
                json!({"sessionMeta":{"one":{"pinned":false}},"openProjectPaths":[]}),
            )
            .unwrap();
            save(&db, json!({"sessionMeta":{"two":{"pinned":true}}})).unwrap();
        }
        let db = Database::open(&file).unwrap();
        let restored = load(&db, legacy()).unwrap();
        assert_eq!(restored["sessionMeta"]["one"]["pinned"], false);
        assert_eq!(restored["sessionMeta"]["two"]["pinned"], true);
        assert_eq!(restored["openProjectPaths"], json!([]));
        assert_eq!(restored["projectMeta"], legacy()["projectMeta"]);
    }

    #[test]
    fn invalid_patch_does_not_change_database_and_removal_is_durable() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        load(&db, legacy()).unwrap();
        assert!(save(&db, json!({"sessionMeta":{"one":{"pinned":"yes"}}})).is_err());
        assert!(save(&db, json!({"openProjectPaths":[],"unknown":true})).is_err());
        assert_eq!(load(&db, Value::Null).unwrap(), legacy());
        save(
            &db,
            json!({"sessionMeta":{"one":null},"projectMeta":{"D:/project":null}}),
        )
        .unwrap();
        assert_eq!(load(&db, legacy()).unwrap()["sessionMeta"], json!({}));
    }
}
