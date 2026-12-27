use super::*;
use crate::{db::Database, sessions};
use serde_json::json;

fn fixture() -> Result<(tempfile::TempDir, Database)> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(&dir.path().join("pi.sqlite"))?;
    Ok((dir, db))
}

fn bind(db: &Database) -> Result<String> {
    let id = sessions::create_session(db, None, None, None, None, None)?.id;
    db.conn().execute(
        "INSERT INTO session_experts (session_id, plugin_id, expert_id, bound_version)
         VALUES (?1, 'test.experts', 'editor', '1.0')",
        [&id],
    )?;
    Ok(id)
}

fn scope(session_id: &str) -> StateScope<'_> {
    StateScope {
        session_id,
        plugin_id: "test.experts",
        expert_id: "editor",
        bound_version: "1.0",
    }
}

#[test]
fn json_and_binary_round_trip_across_reopen_and_remain_session_private() -> Result<()> {
    let (dir, db) = fixture()?;
    let id = bind(&db)?;
    let other_id = bind(&db)?;
    let state = scope(&id);
    let other = scope(&other_id);
    let conn = db.conn();
    let value = json!({"flags": [true, null], "count": 3});
    assert_eq!(state.get(conn, "b")?, None);
    assert_eq!(state.read_file(conn, "b")?, None);
    state.set(conn, "b", &value)?;
    state.set(conn, "a", &Value::Null)?;
    state.write_file(conn, "b", &[0, 255, 1])?;
    state.write_file(conn, "a.txt", &[])?;
    assert!(other.list(conn)?.is_empty());
    assert!(other.list_files(conn)?.is_empty());
    other.set(conn, "b", &json!(4))?;
    other.write_file(conn, "b", b"other")?;
    drop(db);

    let db = Database::open(&dir.path().join("pi.sqlite"))?;
    let conn = db.conn();
    assert_eq!(state.list(conn)?, ["a", "b"]);
    assert_eq!(state.list_files(conn)?, ["a.txt", "b"]);
    assert_eq!(state.get(conn, "a")?, Some(Value::Null));
    assert_eq!(state.get(conn, "b")?, Some(value));
    assert_eq!(state.read_file(conn, "b")?, Some(vec![0, 255, 1]));
    assert_eq!(state.read_file(conn, "a.txt")?, Some(vec![]));
    assert!(state.delete(conn, "b")?);
    assert!(!state.delete(conn, "b")?);
    assert!(state.delete_file(conn, "b")?);
    assert!(!state.delete_file(conn, "b")?);
    assert_eq!(other.get(conn, "b")?, Some(json!(4)));
    assert_eq!(other.read_file(conn, "b")?, Some(b"other".to_vec()));
    Ok(())
}

fn assert_denied(conn: &Connection, state: StateScope<'_>) {
    for error in [
        state.get(conn, "k").unwrap_err(),
        state.set(conn, "k", &json!(2)).unwrap_err(),
        state.delete(conn, "k").unwrap_err(),
        state.list(conn).unwrap_err(),
        state.read_file(conn, "f").unwrap_err(),
        state.write_file(conn, "f", b"changed").unwrap_err(),
        state.delete_file(conn, "f").unwrap_err(),
        state.list_files(conn).unwrap_err(),
    ] {
        assert!(
            error.to_string().starts_with("PERMISSION_DENIED:"),
            "{error}"
        );
    }
}

#[test]
fn every_operation_requires_the_current_binding_and_a_live_session() -> Result<()> {
    let (_dir, db) = fixture()?;
    let id = bind(&db)?;
    let conn = db.conn();
    let state = scope(&id);
    state.set(conn, "k", &json!(1))?;
    state.write_file(conn, "f", b"original")?;
    let unbound = sessions::create_session(&db, None, None, None, None, None)?.id;
    assert_denied(conn, scope(&unbound));
    assert_denied(conn, scope("missing"));
    assert_denied(
        conn,
        StateScope {
            plugin_id: "other",
            ..state
        },
    );
    assert_denied(
        conn,
        StateScope {
            expert_id: "other",
            ..state
        },
    );
    conn.execute(
        "UPDATE session_experts SET bound_version = '2.0' WHERE session_id = ?1",
        [&id],
    )?;
    assert_denied(conn, state);
    let upgraded = StateScope {
        bound_version: "2.0",
        ..state
    };
    assert_eq!(upgraded.get(conn, "k")?, Some(json!(1)));
    assert_eq!(upgraded.read_file(conn, "f")?, Some(b"original".to_vec()));
    conn.execute("UPDATE sessions SET deleted_at = 1 WHERE id = ?1", [&id])?;
    assert_denied(conn, upgraded);
    Ok(())
}

#[test]
fn rejects_invalid_keys_and_unsafe_file_names_on_reads_writes_and_deletes() -> Result<()> {
    let (_dir, db) = fixture()?;
    let id = bind(&db)?;
    let conn = db.conn();
    let state = scope(&id);
    let key = "\u{754c}".repeat(128);
    state.set(conn, &key, &json!(1))?;
    for invalid in ["", "a\0b", "a\nb", &format!("{key}x")] {
        assert!(state.get(conn, invalid).is_err());
        assert!(state.set(conn, invalid, &json!(1)).is_err());
        assert!(state.delete(conn, invalid).is_err());
    }
    for name in [
        "",
        ".",
        "..",
        "../x",
        "..\\x",
        "/x",
        "C:\\x",
        "C:x",
        "a/b",
        "a\\b",
        "\\\\host\\share",
        "a:stream",
        "a\0b",
        "a\nb",
        "x.",
        "x ",
        "*",
        "?",
        "<",
        ">",
        "|",
        "\"",
        "con",
        "pRn.txt",
        "AUX .log",
        "NUL.log.bak",
        "COM1",
        "lPt9.txt",
        "com\u{b9}.txt",
        "LPT\u{b2}",
        "CONIN$",
        "conout$.txt",
        "CLOCK$",
        &"a".repeat(129),
        &"\u{754c}".repeat(43),
    ] {
        assert!(state.read_file(conn, name).is_err(), "{name:?}");
        assert!(state.write_file(conn, name, b"x").is_err(), "{name:?}");
        assert!(state.delete_file(conn, name).is_err(), "{name:?}");
    }
    assert!(state.list_files(conn)?.is_empty());
    state.write_file(conn, &"a".repeat(128), b"allowed")?;
    state.write_file(conn, "com10.txt", b"allowed")?;
    Ok(())
}

#[test]
fn combined_limit_counts_utf8_key_encoded_json_and_blob_and_preserves_rejected_overwrites(
) -> Result<()> {
    let (_dir, db) = fixture()?;
    let id = bind(&db)?;
    let conn = db.conn();
    let state = scope(&id);
    let key = "\u{754c}";
    let value = json!("\n");
    // Three UTF-8 key bytes, two quotes and a two-byte JSON escape.
    let contents = vec![0xff; 10 * 1024 * 1024 - 7];
    state.set(conn, key, &value)?;
    state.write_file(conn, key, &contents)?;
    state.write_file(conn, key, &contents)?;
    state.set(conn, key, &value)?;
    assert!(state.set(conn, key, &json!("abc")).is_err());
    assert_eq!(state.get(conn, key)?, Some(value));
    assert!(state.write_file(conn, "extra", &[1]).is_err());
    assert!(state.set(conn, "extra", &Value::Null).is_err());
    assert!(state
        .write_file(conn, key, &vec![0; contents.len() + 1])
        .is_err());
    assert_eq!(state.read_file(conn, key)?, Some(contents));
    state.delete(conn, key)?;
    state.write_file(conn, "extra", &[1; 7])?;
    state.delete_file(conn, "extra")?;
    state.set(conn, key, &json!(true))?;
    Ok(())
}

#[test]
fn entry_limits_allow_replacement_and_share_the_callers_transaction() -> Result<()> {
    let (_dir, db) = fixture()?;
    let id = bind(&db)?;
    let conn = db.conn();
    let state = scope(&id);
    let tx = conn.unchecked_transaction()?;
    for i in 0..512 {
        state.set(&tx, &i.to_string(), &json!(i))?;
    }
    for i in 0..256 {
        state.write_file(&tx, &i.to_string(), &[])?;
    }
    assert!(state.set(&tx, "extra", &Value::Null).is_err());
    assert!(state.write_file(&tx, "extra", &[]).is_err());
    state.set(&tx, "0", &json!(true))?;
    state.write_file(&tx, "0", b"new")?;
    assert_eq!(state.list(&tx)?.len(), 512);
    assert_eq!(state.list_files(&tx)?.len(), 256);
    assert_eq!(state.get(&tx, "0")?, Some(json!(true)));
    assert_eq!(state.read_file(&tx, "0")?, Some(b"new".to_vec()));
    tx.rollback()?;
    assert!(state.list(conn)?.is_empty());
    assert!(state.list_files(conn)?.is_empty());
    Ok(())
}
