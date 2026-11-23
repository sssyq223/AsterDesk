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
                    _ => return false,
                };
                value.as_str().is_some_and(|s| s.chars().count() <= limit)
            })
        }),
        _ => false,
    })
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
