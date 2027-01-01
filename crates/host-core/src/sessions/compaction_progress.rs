use super::{session_exists, Database};
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const NAMESPACE: &str = "session.compaction-progress.v1";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompactionProgress {
    version: u8,
    pub(super) id: String,
    pub(super) through_message_id: String,
    phase: String,
    attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started_at: Option<String>,
}

fn phase_order(phase: &str) -> u8 {
    match phase {
        "running" => 0,
        "prepared" => 1,
        _ => 2,
    }
}

pub fn read(db: &Database, session_id: &str) -> Result<Option<CompactionProgress>> {
    db.kv_get(NAMESPACE, session_id)?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

pub fn write(db: &Database, session_id: &str, value: CompactionProgress) -> Result<()> {
    if !session_exists(db, session_id)?
        || value.version != 1
        || value.attempt == 0
        || value.id.is_empty()
        || value.id.len() > 128
        || value.through_message_id.is_empty()
        || value.through_message_id.len() > 512
        || !matches!(
            value.phase.as_str(),
            "running" | "prepared" | "failed" | "interrupted"
        )
    {
        return Err(anyhow!("invalid compaction progress"));
    }
    if let Some(previous) = read(db, session_id)? {
        if previous.id != value.id || previous.through_message_id != value.through_message_id {
            return Err(anyhow!(
                "unfinished compaction must retain its original display anchor"
            ));
        }
        if value.attempt < previous.attempt
            || (value.attempt == previous.attempt
                && phase_order(&value.phase) < phase_order(&previous.phase))
        {
            return Ok(());
        }
    }
    db.kv_set(NAMESPACE, session_id, &serde_json::to_value(value)?)
}

pub fn clear(db: &Database, session_id: &str) -> Result<()> {
    db.kv_delete(NAMESPACE, session_id)
}

/// Only a matching durable receipt settles this slot. An old duplicate cannot clear a retry.
pub fn complete(db: &Database, session_id: &str, details: Option<&Value>) -> Result<()> {
    let id = details
        .and_then(|d| d.get("presentation"))
        .and_then(|p| p.get("id"))
        .and_then(Value::as_str);
    if read(db, session_id)?
        .as_ref()
        .is_some_and(|p| Some(p.id.as_str()) == id)
    {
        clear(db, session_id)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn progress(phase: &str, attempt: u32) -> CompactionProgress {
        serde_json::from_value(json!({"version":1,"id":"slot","throughMessageId":"origin","phase":phase,"attempt":attempt})).unwrap()
    }

    #[test]
    fn prepared_is_ordered_and_interrupts_on_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prepared.sqlite");
        let db = Database::open(&path).unwrap();
        let session = super::super::create_session(&db, None, None, None, None, None).unwrap();
        write(&db, &session.id, progress("running", 1)).unwrap();
        let mut prepared = progress("prepared", 1);
        prepared.started_at = Some("2027-01-01T12:00:00.000Z".into());
        write(&db, &session.id, prepared.clone()).unwrap();
        write(&db, &session.id, progress("running", 1)).unwrap();
        assert_eq!(read(&db, &session.id).unwrap(), Some(prepared.clone()));
        for phase in ["failed", "interrupted"] {
            write(&db, &session.id, progress(phase, 1)).unwrap();
            write(&db, &session.id, prepared.clone()).unwrap();
            assert_eq!(read(&db, &session.id).unwrap().unwrap().phase, phase);
        }
        write(&db, &session.id, progress("running", 2)).unwrap();
        prepared.attempt = 2;
        write(&db, &session.id, prepared.clone()).unwrap();
        write(&db, &session.id, progress("failed", 1)).unwrap();
        assert_eq!(read(&db, &session.id).unwrap(), Some(prepared.clone()));
        drop(db);
        let db = Database::open(&path).unwrap();
        prepared.phase = "interrupted".into();
        assert_eq!(read(&db, &session.id).unwrap(), Some(prepared));
        complete(
            &db,
            &session.id,
            Some(&json!({"presentation":{"id":"slot"}})),
        )
        .unwrap();
        assert!(read(&db, &session.id).unwrap().is_none());
    }

    #[test]
    fn optional_started_at_roundtrips_and_survives_host_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session = super::super::create_session(&db, None, None, None, None, None).unwrap();
        let mut legacy = json!({"version":1,"id":"slot","throughMessageId":"origin","phase":"running","attempt":1});
        let value: CompactionProgress = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(&value).unwrap(), legacy);
        write(&db, &session.id, value).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        legacy["phase"] = json!("interrupted");
        assert_eq!(
            serde_json::to_value(read(&db, &session.id).unwrap()).unwrap(),
            legacy
        );

        let mut timestamped = legacy;
        timestamped["attempt"] = json!(2);
        timestamped["phase"] = json!("running");
        timestamped["startedAt"] = json!("2026-12-29T16:01:00.000Z");
        let value: CompactionProgress = serde_json::from_value(timestamped.clone()).unwrap();
        assert_eq!(serde_json::to_value(&value).unwrap(), timestamped);
        write(&db, &session.id, value).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        timestamped["phase"] = json!("interrupted");
        assert_eq!(
            serde_json::to_value(read(&db, &session.id).unwrap()).unwrap(),
            timestamped
        );
    }

    #[test]
    fn retry_keeps_anchor_and_survives_host_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session = super::super::create_session(&db, None, None, None, None, None).unwrap();
        write(&db, &session.id, progress("running", 1)).unwrap();
        write(&db, &session.id, progress("failed", 1)).unwrap();
        write(&db, &session.id, progress("running", 1)).unwrap();
        assert_eq!(read(&db, &session.id).unwrap().unwrap().phase, "failed");
        drop(db);
        let db = Database::open(&path).unwrap();
        write(&db, &session.id, progress("running", 2)).unwrap();
        db.boot_maintenance().unwrap();
        assert_eq!(
            read(&db, &session.id).unwrap().unwrap().phase,
            "interrupted"
        );
        write(&db, &session.id, progress("running", 3)).unwrap();
        let mut moved = progress("running", 3);
        moved.through_message_id = "new-tail".into();
        assert!(write(&db, &session.id, moved).is_err());
        complete(
            &db,
            &session.id,
            Some(&json!({"presentation":{"id":"older"}})),
        )
        .unwrap();
        assert!(read(&db, &session.id).unwrap().is_some());
        complete(
            &db,
            &session.id,
            Some(&json!({"presentation":{"id":"slot"}})),
        )
        .unwrap();
        assert!(read(&db, &session.id).unwrap().is_none());
    }
}
