use super::*;

#[test]
fn assistant_memory_is_independent_isolated_durable_and_revocable() {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let path = dir.path().join("assistant-memory.sqlite");
    let id;
    {
        let db = enabled_db(&path);
        crate::assistant_identity::register(&db, "excluded").unwrap();
        db.set_setting("activeMemory", &json!({"enabled":false,"sessionIds":[]}))
            .unwrap();
        assert!(db.active_memory_allowed("excluded").unwrap());
        assert!(!db.active_memory_allowed("pilot").unwrap());
        let args = json!({"title":"Verified project update", "content":"AsterDesk: task abc reported tests passed; review still pending", "scope":"daily"});
        let saved = db
            .execute_memory_tool("memory_save", &args, "excluded", None)
            .unwrap();
        id = saved["id"].as_str().unwrap().to_string();
        assert!(saved["scopeKey"]
            .as_str()
            .unwrap()
            .contains("assistant-memory:excluded"));
        let again = db
            .execute_memory_tool("memory_save", &args, "excluded", None)
            .unwrap();
        assert_eq!(saved["id"], again["id"]);
        assert!(db.execute_memory_tool("memory_save", &json!({"title":"Commitment","content":"Ask before architecture changes","scope":"session"}), "excluded", None).is_ok());
        assert!(db.execute_memory_tool("memory_save", &json!({"title":"No project","content":"no implicit project write","scope":"project"}), "excluded", None).is_err());
        db.set_setting(
            "activeMemory",
            &json!({"enabled":true,"sessionIds":["pilot"]}),
        )
        .unwrap();
        assert!(db
            .execute_memory_tool("memory_get", &json!({"id":id}), "pilot", None)
            .is_err());
        assert!(!db
            .active_memory_directory("pilot", None, None, 0, 20)
            .unwrap()
            .to_string()
            .contains("Verified project update"));
        assert!(db
            .active_memory_directory("excluded", None, None, 0, 20)
            .unwrap()
            .to_string()
            .contains("Verified project update"));
    }
    let db = Database::open(&path).unwrap();
    assert!(db
        .execute_memory_tool("memory_get", &json!({"id":id}), "excluded", None)
        .is_ok());
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantEnabled":false}),
    )
    .unwrap();
    assert!(db.active_memory_allowed("pilot").unwrap());
    assert!(db
        .execute_memory_tool("memory_get", &json!({"id":id}), "excluded", None)
        .is_err());
    assert!(db
        .active_memory_directory("excluded", None, None, 0, 20)
        .is_err());
    assert!(db.memory_get(&id, false).unwrap().is_some());
}

#[test]
fn assistant_cross_project_grant_is_read_only_bounded_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let saved = db.execute_memory_tool("memory_save", &json!({
        "title":"ProjectFingerprint", "content":format!("ProjectFingerprint {}", "verified ".repeat(200)),
        "scope":"project"
    }), "pilot", project.to_str()).unwrap();
    let id = json!({"id":saved["id"]});
    let query = json!({"query":"ProjectFingerprint"});
    assert!(db
        .execute_memory_tool("memory_get", &id, "excluded", None)
        .is_err());
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    let results = db
        .execute_memory_tool("memory_recall", &query, "excluded", None)
        .unwrap();
    assert_eq!(results[0]["id"], saved["id"]);
    assert!(results[0]["preview"].as_str().unwrap().chars().count() <= 600);
    assert!(results[0].get("content").is_none());
    assert_eq!(
        db.execute_memory_tool("memory_get", &id, "excluded", None)
            .unwrap()["content"],
        saved["content"]
    );
    for tool in ["memory_update", "memory_forget", "memory_restore"] {
        assert!(db.execute_memory_tool(tool, &id, "excluded", None).is_err());
    }
    assert!(db
        .execute_memory_tool("memory_get", &id, "pilot", None)
        .is_err());
    assert!(!db
        .execute_memory_tool("memory_recall", &query, "pilot", None)
        .unwrap()
        .to_string()
        .contains("ProjectFingerprint"));
    assert!(db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"ProjectFingerprint","date":"2026-02-30"}),
            "excluded",
            None
        )
        .is_err());
    let dated = db.execute_memory_tool("memory_save", &json!({"title":"DatedFingerprint","content":"DatedFingerprint verified","date":"2026-10-13"}), "pilot", project.to_str()).unwrap();
    let matches = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"DatedFingerprint","date":"2026-10-13","limit":1}),
            "excluded",
            None,
        )
        .unwrap();
    assert_eq!(matches.as_array().unwrap().len(), 1);
    assert_eq!(matches[0]["id"], dated["id"]);
    db.memory_forget(saved["id"].as_str().unwrap()).unwrap();
    assert!(db
        .execute_memory_tool("memory_get", &id, "excluded", None)
        .is_err());
    assert!(db
        .execute_memory_tool("memory_recall", &query, "excluded", None)
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false}),
    )
    .unwrap();
    assert!(db
        .execute_memory_tool("memory_get", &json!({"id":dated["id"]}), "excluded", None)
        .is_err());
}

#[test]
fn assistant_cross_project_read_isolates_foreign_sessions_and_other_assistants() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("iso.sqlite"));
    for sid in ["assistant-a", "assistant-b"] {
        db.conn
            .execute(
                "INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES(?1,?1,'agent',1,1)",
                [sid],
            )
            .unwrap();
        crate::assistant_identity::register(&db, sid).unwrap();
    }
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    let other_session = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"SecretSession","content":"SecretSession private worker note","scope":"session"}),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    let other_assistant_daily = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"OtherAssistantDaily","content":"OtherAssistantDaily private diary","scope":"daily"}),
            "assistant-b",
            None,
        )
        .unwrap();
    let own_session = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"OwnSession","content":"OwnSession commitment","scope":"session"}),
            "assistant-a",
            None,
        )
        .unwrap();
    let own_daily = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"OwnDaily","content":"OwnDaily note","scope":"daily"}),
            "assistant-a",
            None,
        )
        .unwrap();
    let project_daily = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"ProjectDaily","content":"ProjectDaily worker progress","scope":"daily"}),
            "pilot",
            project.to_str(),
        )
        .unwrap();

    // Foreign session and foreign assistant daily records must be inaccessible.
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &json!({"id":other_session["id"]}),
            "assistant-a",
            None
        )
        .is_err());
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &json!({"id":other_assistant_daily["id"]}),
            "assistant-a",
            None
        )
        .is_err());
    assert!(db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"SecretSession"}),
            "assistant-a",
            None
        )
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    assert!(db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"OtherAssistantDaily"}),
            "assistant-a",
            None
        )
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    let dir_json = db
        .active_memory_directory("assistant-a", None, None, 0, 20)
        .unwrap()
        .to_string();
    assert!(!dir_json.contains("SecretSession"));
    assert!(!dir_json.contains("OtherAssistantDaily"));

    // Own session/daily and worker project daily records remain readable.
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &json!({"id":own_session["id"]}),
            "assistant-a",
            None
        )
        .is_ok());
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &json!({"id":own_daily["id"]}),
            "assistant-a",
            None
        )
        .is_ok());
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &json!({"id":project_daily["id"]}),
            "assistant-a",
            None
        )
        .is_ok());
    assert!(dir_json.contains("OwnSession"));
    assert!(dir_json.contains("OwnDaily"));
    assert!(dir_json.contains("ProjectDaily"));
}

#[test]
fn assistant_directory_is_opt_in_paginated_metadata_not_progress() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("directory.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let args = json!({"sessionQuery":"Directory fixture"});
    assert!(db.assistant_session_summaries("excluded", &args).is_err());
    for n in 0..25 {
        crate::sessions::create_session(
            &db,
            Some(format!("Directory fixture {n}")),
            None,
            None,
            None,
            None,
        )
        .unwrap();
    }
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    assert!(db.assistant_session_summaries("pilot", &args).is_err());
    assert_eq!(
        db.active_memory_directory("excluded", None, None, 0, 4)
            .unwrap()["assistantCrossProjectRead"],
        true
    );
    let first = db.assistant_session_summaries("excluded", &args).unwrap();
    assert_eq!(first["sessions"].as_array().unwrap().len(), 20);
    assert_eq!(first["hasMore"], true);
    assert_eq!(first["nextOffset"], 20);
    let second = db
        .assistant_session_summaries(
            "excluded",
            &json!({"sessionQuery":"Directory fixture","offset":20}),
        )
        .unwrap();
    assert_eq!(second["sessions"].as_array().unwrap().len(), 5);
    assert_eq!(second["hasMore"], false);
    for entry in first["sessions"].as_array().unwrap() {
        assert!(entry.get("content").is_none());
        assert!(entry.get("messages").is_none());
        assert!(entry.get("completed").is_none());
        assert!(!second["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["sessionId"] == entry["sessionId"]));
    }
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false}),
    )
    .unwrap();
    assert!(db.assistant_session_summaries("excluded", &args).is_err());
}

#[test]
fn assistant_search_shares_full_text_matching_and_keeps_read_boundaries() {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let project = dir.path().join("agent-memory");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("search.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let old = db.execute_memory_tool("memory_save", &json!({
        "title":"Handoff: AsterDesk lifecycle", "content":"agent-memory: baseline tests passed; older acceptance pending",
        "date":"2026-10-26"
    }), "pilot", project.to_str()).unwrap();
    let recent = db.execute_memory_tool("memory_save", &json!({
        "title":"Handoff: central dialogs", "content":"AsterDesk agent-memory: latest dialogs packaged; user acceptance pending. 记忆 检索 已验证。",
        "date":"2026-10-27"
    }), "pilot", project.to_str()).unwrap();
    let foreign = db.execute_memory_tool("memory_save", &json!({
        "title":"Project only", "content":"AsterDesk agent-memory foreign boundary", "scope":"project"
    }), "pilot", project.to_str()).unwrap();
    let queries = [
        "AsterDesk pending",
        "agent-memory dialogs",
        "记忆 检索",
        "AsterDesk OR missing",
        "\"AsterDesk\" pending",
    ];
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    for query in queries {
        let args = json!({"query":query,"scope":"daily","date":"2026-10-27","limit":50,"includeGlobal":false});
        let ordinary = db
            .execute_memory_tool("memory_search", &args, "pilot", project.to_str())
            .unwrap();
        let expected: Vec<_> = ordinary
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].clone())
            .collect();
        if !query.contains("missing") {
            assert_eq!(
                expected,
                vec![recent["id"].clone()],
                "ordinary query: {query}"
            );
        }
        for tool in ["memory_search", "memory_recall"] {
            let assistant = db
                .execute_memory_tool(tool, &args, "excluded", None)
                .unwrap();
            let actual: Vec<_> = assistant
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].clone())
                .collect();
            assert_eq!(actual, expected, "{tool} query: {query}");
            for row in assistant.as_array().unwrap() {
                assert!(row.get("content").is_none());
                assert!(row["preview"].as_str().unwrap().chars().count() <= 600);
            }
        }
    }
    // Compare result ordering, not just membership, with the ordinary engine.
    for (title, content) in [
        ("RankingFingerprint pending", "short".to_string()),
        (
            "Long ranking fixture",
            format!("RankingFingerprint pending {}", "detail ".repeat(80)),
        ),
    ] {
        db.execute_memory_tool(
            "memory_save",
            &json!({"title":title,"content":content,"scope":"project"}),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    }
    for limit in [1, 50] {
        let args = json!({"query":"RankingFingerprint pending","scope":"project","includeGlobal":false,"limit":limit});
        let ordinary = db
            .execute_memory_tool("memory_search", &args, "pilot", project.to_str())
            .unwrap();
        let expected: Vec<_> = ordinary
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].clone())
            .collect();
        assert_eq!(expected.len(), if limit == 1 { 1 } else { 2 });
        for tool in ["memory_search", "memory_recall"] {
            let result = db
                .execute_memory_tool(tool, &args, "excluded", None)
                .unwrap();
            let actual: Vec<_> = result
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].clone())
                .collect();
            assert_eq!(actual, expected, "ranking: {tool}");
        }
    }
    // Date/scope filtering and the result cap still apply to cross-project reads.
    let args = json!({"query":"AsterDesk pending","scope":"daily","limit":1});
    let result = db
        .execute_memory_tool("memory_search", &args, "excluded", None)
        .unwrap();
    assert_eq!(result.as_array().unwrap().len(), 1);
    let old_only = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"AsterDesk pending","scope":"daily","date":"2026-10-26"}),
            "excluded",
            None,
        )
        .unwrap();
    assert_eq!(old_only[0]["id"], old["id"]);
    let project_only = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"AsterDesk boundary","scope":"project"}),
            "excluded",
            None,
        )
        .unwrap();
    assert_eq!(project_only[0]["id"], foreign["id"]);
    assert!(db
        .execute_memory_tool(
            "memory_update",
            &json!({"id":recent["id"],"content":"unauthorized"}),
            "excluded",
            None
        )
        .is_err());
    db.memory_forget(recent["id"].as_str().unwrap()).unwrap();
    let remaining = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"agent-memory dialogs"}),
            "excluded",
            None,
        )
        .unwrap();
    assert!(remaining
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["id"] != recent["id"]));
    assert!(!remaining.as_array().unwrap().is_empty()); // Other undeleted partial matches remain valid.
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false}),
    )
    .unwrap();
    assert!(db
        .execute_memory_tool("memory_search", &args, "excluded", None)
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    assert!(db
        .execute_memory_tool("memory_get", &json!({"id":foreign["id"]}), "excluded", None)
        .is_err());
}

#[test]
fn assistant_directory_browses_authorized_scopes_and_revokes_cleanly() {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = enabled_db(&dir.path().join("directory.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let today = chrono::Local::now().date_naive().to_string();
    let first = db.execute_memory_tool("memory_save", &json!({"title":"Current nonproject handoff", "content":"Latest release; user acceptance pending", "date":today}), "pilot", None).unwrap();
    let second = db.execute_memory_tool("memory_save", &json!({"title":"Other recent handoff", "content":"Other pending review", "date":today}), "pilot", None).unwrap();
    let old = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"Older handoff", "content":"Older status", "date":"2020-01-02"}),
            "pilot",
            None,
        )
        .unwrap();
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    let directory = db
        .active_memory_directory("excluded", None, None, 0, 4)
        .unwrap();
    assert_eq!(directory["assistantCrossProjectRead"], true);
    let group = directory["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["scope"] == "daily" && g["date"] == today)
        .unwrap();
    assert_eq!(group["total"], 2);
    assert!(group["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["id"] == first["id"]));
    assert!(!directory.to_string().contains(old["id"].as_str().unwrap()));
    for entry in group["entries"].as_array().unwrap() {
        assert!(entry.get("content").is_none());
    }
    let page = db
        .execute_memory_tool(
            "memory_list",
            &json!({"view":"directory","scope":"daily","date":today,"limit":1}),
            "excluded",
            None,
        )
        .unwrap();
    assert_eq!(page["groups"][0]["hasMore"], true);
    assert_eq!(page["groups"][0]["nextOffset"], 1);
    let next = db
        .active_memory_directory("excluded", Some("daily"), Some(&today), 1, 1)
        .unwrap();
    assert_ne!(
        page["groups"][0]["entries"][0]["id"],
        next["groups"][0]["entries"][0]["id"]
    );
    assert_eq!(next["groups"][0]["hasMore"], false);
    assert_eq!(
        db.active_memory_directory("excluded", Some("daily"), Some("2020-01-02"), 0, 4)
            .unwrap()["groups"][0]["entries"][0]["id"],
        old["id"]
    );
    assert!(db
        .execute_memory_tool("memory_get", &json!({"id":first["id"]}), "excluded", None)
        .is_ok());
    assert!(db
        .execute_memory_tool(
            "memory_update",
            &json!({"id":first["id"],"content":"forbidden"}),
            "excluded",
            None
        )
        .is_err());
    db.memory_forget(second["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        db.active_memory_directory("excluded", Some("daily"), Some(&today), 0, 4)
            .unwrap()["groups"][0]["total"],
        1
    );
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false}),
    )
    .unwrap();
    assert_eq!(
        db.active_memory_directory("excluded", Some("daily"), Some(&today), 0, 4)
            .unwrap()["groups"][0]["total"],
        0
    );
    assert!(db
        .execute_memory_tool("memory_get", &json!({"id":first["id"]}), "excluded", None)
        .is_err());
    assert_eq!(
        db.active_memory_directory("pilot", Some("daily"), Some(&today), 0, 4)
            .unwrap()["groups"][0]["total"],
        1
    );
}

#[test]
fn assistant_project_pulse_memories_respects_grant_and_combines_project_and_tagged_hot_cards() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("AsterDesk");
    let other = dir.path().join("OtherRepo");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let db = enabled_db(&dir.path().join("pulse.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();

    // 1. Project-scoped active card
    let proj_hot = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "project",
                "topicKey": "asterdesk/db-v27",
                "status": "active",
                "title": "Project hot card",
                "content": "SQLite v27 active schema work."
            }),
            "pilot",
            project.to_str(),
        )
        .unwrap();

    // 2. Non-project daily card tagged with projectTag='asterdesk' (case-insensitive)
    let tagged_hot = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "topicKey": "asterdesk/cua-background-input",
                "status": "waiting",
                "projectTag": "asterdesk",
                "title": "CUA background input",
                "content": "Switch keyboard input to UIA/PostMessage."
            }),
            "pilot",
            None,
        )
        .unwrap();

    // 3. Cold card (done) and unrelated project card must be excluded from hot pulse
    db.execute_memory_tool(
        "memory_save",
        &json!({
            "scope": "daily",
            "topicKey": "asterdesk/old-settled",
            "status": "done",
            "projectTag": "AsterDesk",
            "title": "Settled item",
            "content": "Already landed."
        }),
        "pilot",
        None,
    )
    .unwrap();
    db.execute_memory_tool(
        "memory_save",
        &json!({
            "scope": "project",
            "title": "Other project card",
            "content": "Belongs to OtherRepo."
        }),
        "pilot",
        other.to_str(),
    )
    .unwrap();

    // Blocked before assistantCrossProjectRead is granted, and always blocked for workers.
    assert!(db
        .assistant_recent_memory_memories("excluded", 7, 30)
        .is_err());
    assert!(db
        .assistant_project_pulse_memories("excluded", project.to_str().unwrap(), 15)
        .is_err());
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    assert!(db
        .assistant_project_pulse_memories("pilot", project.to_str().unwrap(), 15)
        .is_err());

    let pulse = db
        .assistant_project_pulse_memories("excluded", project.to_str().unwrap(), 15)
        .unwrap();
    let items = pulse["memories"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    let ids: Vec<&str> = items
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&proj_hot["id"].as_str().unwrap()));
    assert!(ids.contains(&tagged_hot["id"].as_str().unwrap()));

    let activity = db
        .assistant_recent_memory_memories("excluded", 7, 30)
        .unwrap();
    let day = &activity["days"][0];
    assert!(day["date"].as_str().is_some());
    let projects = day["projects"].as_array().unwrap();
    let tagged_group = projects
        .iter()
        .find(|group| group["project"] == "asterdesk")
        .unwrap();
    assert!(tagged_group["memories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|memory| memory["id"] == tagged_hot["id"]));

    // Verify local YYYY-MM-DD HH:mm timestamps are exposed on pulse, directory,
    let recent_memories = day["projects"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|group| group["memories"].as_array().unwrap().iter())
        .collect::<Vec<_>>();
    assert!(recent_memories
        .iter()
        .any(|memory| memory["id"] == tagged_hot["id"]));
    for memory in recent_memories {
        assert!(memory.get("content").is_none());
        assert!(memory["preview"].as_str().unwrap().len() <= 512);
        assert!(memory.get("metadata").is_some());
        assert_eq!(memory["date"], day["date"]);
    }
    // session summaries, and both assistant & ordinary memory reads.
    let assert_local_minute = |val: &Value, ms_key: &str, local_key: &str| {
        let ms = val[ms_key].as_i64().unwrap();
        let local = val[local_key].as_str().unwrap();
        assert_eq!(local, crate::db::memory::ms_to_local_minute(ms));
        assert_eq!(local.len(), 16);
        assert_eq!(&local[4..5], "-");
        assert_eq!(&local[7..8], "-");
        assert_eq!(&local[10..11], " ");
        assert_eq!(&local[13..14], ":");
    };
    for item in items {
        assert_local_minute(item, "updatedAt", "updatedAtLocal");
    }
    let assistant_get = db
        .execute_memory_tool(
            "memory_get",
            &json!({"id": tagged_hot["id"]}),
            "excluded",
            None,
        )
        .unwrap();
    assert_local_minute(&assistant_get, "createdAt", "createdAtLocal");
    assert_local_minute(&assistant_get, "updatedAt", "updatedAtLocal");
    let assistant_search = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query": "PostMessage"}),
            "excluded",
            None,
        )
        .unwrap();
    assert_local_minute(&assistant_search[0], "createdAt", "createdAtLocal");
    assert_local_minute(&assistant_search[0], "updatedAt", "updatedAtLocal");
    let ordinary_get = db
        .execute_memory_tool(
            "memory_get",
            &json!({"id": proj_hot["id"]}),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    assert_local_minute(&ordinary_get, "createdAt", "createdAtLocal");
    assert_local_minute(&ordinary_get, "updatedAt", "updatedAtLocal");
    let ordinary_recall = db
        .execute_memory_tool(
            "memory_recall",
            &json!({"query": "SQLite v27"}),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    assert_local_minute(&ordinary_recall[0], "createdAt", "createdAtLocal");
    assert_local_minute(&ordinary_recall[0], "updatedAt", "updatedAtLocal");
    let directory = db
        .active_memory_directory("excluded", None, None, 0, 10)
        .unwrap();
    let dir_entries = directory["groups"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|g| g["entries"].as_array().unwrap().iter())
        .collect::<Vec<_>>();
    assert!(!dir_entries.is_empty());
    assert_local_minute(dir_entries[0], "updatedAt", "updatedAtLocal");
}

#[test]
fn assistant_recent_memory_is_bounded_date_scoped_and_project_isolated() {
    let dir = tempfile::tempdir().unwrap();
    let project_a = dir.path().join("left").join("AsterDesk");
    let project_b = dir.path().join("right").join("AsterDesk");
    std::fs::create_dir_all(&project_a).unwrap();
    std::fs::create_dir_all(&project_b).unwrap();
    let db = enabled_db(&dir.path().join("recent.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();
    db.set_setting(
        "activeMemory",
        &json!({
            "enabled": true,
            "sessionIds": ["pilot", "excluded"],
            "assistantCrossProjectRead": true
        }),
    )
    .unwrap();

    let today = chrono::Local::now().date_naive();
    let save_daily =
        |title: &str, date: String, status: &str, session: &str, project: Option<&str>| {
            db.execute_memory_tool(
                "memory_save",
                &json!({
                    "title": title,
                    "content": format!("{title} {}", "🙂".repeat(400)),
                    "scope": "daily",
                    "date": date,
                    "status": status,
                    "projectTag": "shared-tag"
                }),
                session,
                project,
            )
            .unwrap()
        };

    let current = save_daily(
        "Current assistant",
        today.to_string(),
        "active",
        "excluded",
        None,
    );
    let left = save_daily(
        "Left project",
        (today - chrono::Duration::days(1)).to_string(),
        "active",
        "pilot",
        project_a.to_str(),
    );
    let right = save_daily(
        "Right project",
        (today - chrono::Duration::days(1)).to_string(),
        "waiting",
        "pilot",
        project_b.to_str(),
    );
    let done = save_daily(
        "Done daily",
        today.to_string(),
        "done",
        "pilot",
        project_a.to_str(),
    );
    let old = save_daily(
        "Too old",
        (today - chrono::Duration::days(7)).to_string(),
        "active",
        "pilot",
        project_a.to_str(),
    );
    let future = save_daily(
        "Future daily",
        (today + chrono::Duration::days(1)).to_string(),
        "active",
        "pilot",
        project_a.to_str(),
    );
    let project_only = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"Project scope","content":"project only","scope":"project"}),
            "pilot",
            project_a.to_str(),
        )
        .unwrap();
    let session_only = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"Session scope","content":"session only","scope":"session"}),
            "pilot",
            None,
        )
        .unwrap();
    let global_only = db
        .execute_memory_tool(
            "memory_save",
            &json!({"title":"Global scope","content":"global only","scope":"global"}),
            "pilot",
            None,
        )
        .unwrap();

    assert!(db.assistant_recent_memory_memories("pilot", 7, 40).is_err());
    let recent = db
        .assistant_recent_memory_memories("excluded", 7, 40)
        .unwrap();
    let memories = recent["days"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|day| day["projects"].as_array().unwrap())
        .flat_map(|group| group["memories"].as_array().unwrap())
        .collect::<Vec<_>>();
    let ids = memories
        .iter()
        .map(|memory| memory["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(ids.contains(&current["id"].as_str().unwrap()));
    assert!(ids.contains(&left["id"].as_str().unwrap()));
    assert!(ids.contains(&right["id"].as_str().unwrap()));
    for excluded in [
        &done,
        &old,
        &future,
        &project_only,
        &session_only,
        &global_only,
    ] {
        if let Some(id) = excluded.get("id").and_then(Value::as_str) {
            assert!(!ids.contains(&id));
        }
    }
    assert!(memories.iter().all(|memory| {
        memory["preview"].as_str().unwrap().as_bytes().len() <= 512
            && memory.get("content").is_none()
            && memory["metadata"]["status"] != "done"
    }));
    let project_groups = recent["days"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|day| day["projects"].as_array().unwrap())
        .filter(|group| group["project"] != "shared-tag")
        .collect::<Vec<_>>();
    assert!(project_groups.iter().any(|group| group["memories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|memory| memory["id"] == left["id"])));
    assert!(project_groups.iter().any(|group| group["memories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|memory| memory["id"] == right["id"])));
    assert_ne!(
        project_groups
            .iter()
            .find(|group| group["memories"]
                .as_array()
                .unwrap()
                .iter()
                .any(|memory| memory["id"] == left["id"]))
            .unwrap()["project"],
        project_groups
            .iter()
            .find(|group| group["memories"]
                .as_array()
                .unwrap()
                .iter()
                .any(|memory| memory["id"] == right["id"]))
            .unwrap()["project"]
    );

    let limited = db
        .assistant_recent_memory_memories("excluded", 7, 2)
        .unwrap();
    let limited_count = limited["days"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|day| day["projects"].as_array().unwrap())
        .map(|group| group["memories"].as_array().unwrap().len())
        .sum::<usize>();
    assert_eq!(limited_count, 2);

    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot","excluded"],"assistantCrossProjectRead":false}),
    )
    .unwrap();
    assert!(db
        .assistant_recent_memory_memories("excluded", 7, 40)
        .is_err());
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot","excluded"],"assistantCrossProjectRead":true,"assistantEnabled":false}),
    )
    .unwrap();
    assert!(db
        .assistant_recent_memory_memories("excluded", 7, 40)
        .is_err());
}
