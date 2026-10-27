use super::*;
use serde_json::json;

fn enabled_db(path: &Path) -> Database {
    let db = Database::open(path).unwrap();
    db.conn().execute("INSERT INTO sessions (id,created_at,updated_at) VALUES ('pilot',1,1),('excluded',1,1)", []).unwrap();
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"]})).unwrap();
    db
}

#[test]
fn daily_memory_is_partitioned_deduplicated_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let other = dir.path().join("other");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    let args = json!({"title":"Release lesson", "content":"Release verification passed", "scope":"daily"});
    let saved = db.execute_memory_tool("memory_save", &args, "pilot", project.to_str()).unwrap();
    let repeated = db.execute_memory_tool("memory_save", &args, "pilot", project.to_str()).unwrap();
    assert_eq!(saved["id"], repeated["id"]);
    assert_eq!(saved["source"], "agent:pilot");
    let id = json!({"id":saved["id"]});
    assert!(db.execute_memory_tool("memory_get", &id, "pilot", project.to_str()).is_ok());
    assert!(db.execute_memory_tool("memory_get", &id, "pilot", other.to_str()).is_err());
    assert!(db.execute_memory_tool("memory_get", &id, "pilot", None).is_err());
    let query = json!({"query":"Release"});
    assert!(db.execute_memory_tool("memory_recall", &query, "pilot", project.to_str()).unwrap().to_string().contains("Release verification"));
    assert!(!db.execute_memory_tool("memory_recall", &query, "pilot", other.to_str()).unwrap().to_string().contains("Release verification"));
    assert!(db.execute_memory_tool("memory_recall", &query, "excluded", project.to_str()).is_err());
    db.set_setting("activeMemory", &json!({"enabled":false,"sessionIds":["pilot"]})).unwrap();
    assert!(db.execute_memory_tool("memory_get", &id, "pilot", project.to_str()).is_err());
    assert!(db.memory_get(saved["id"].as_str().unwrap(), false).unwrap().is_some());
}

#[test]
fn daily_memory_supports_nonproject_dates_and_rejects_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    let saved = db.execute_memory_tool("memory_save", &json!({"title":"Learning", "content":"Verified keyboard workflow", "date":"2026-10-13"}), "pilot", None).unwrap();
    assert_eq!(saved["scope"], "daily");
    assert!(saved["scopeKey"].as_str().unwrap().contains("2026-10-13"));
    let list = db.execute_memory_tool("memory_list", &json!({"scope":"daily","date":"2026-10-13"}), "pilot", None).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert!(db.execute_memory_tool("memory_list", &json!({"scope":"daily","date":"2026-02-30"}), "pilot", None).is_err());
    for secret in ["api_key=private", "authorization: Bearer private", "password=private"] {
        assert!(db.execute_memory_tool("memory_save", &json!({"title":"Secret", "content":secret}), "pilot", None).is_err());
    }
    assert_eq!(db.memory_project_path("pilot").unwrap(), None);
    assert!(db.memory_project_path("missing").is_err());
}

#[test]
fn global_memory_tools_propose_but_cannot_silently_mutate() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    let candidate = db.execute_memory_tool("memory_save", &json!({"scope":"global","title":"Replies", "content":"The user explicitly prefers concise replies", "kind":"preference"}), "pilot", None).unwrap();
    assert_eq!(candidate["status"], "pending_confirmation");
    assert!(db.memory_list("global", "", false, 50).unwrap().is_empty());
    let saved = db.memory_save(None,"global","","Replies","Prefer concise replies","preference","user",None,false).unwrap();
    for tool in ["memory_update", "memory_forget", "memory_restore"] {
        assert!(db.execute_memory_tool(tool,&json!({"id":saved.id,"content":"Changed"}),"pilot",None).is_err());
    }
    assert!(db.execute_memory_tool("memory_get",&json!({"id":saved.id}),"pilot",None).is_ok());
}

#[test]
fn daily_memory_v21_migration_preserves_records_fts_and_deleted_revisions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let initialized = Database::open(&path).unwrap();
        let old = initialized.conn();
        old.execute_batch("DROP TRIGGER memory_records_ai; DROP TRIGGER memory_records_ad; DROP TRIGGER memory_records_au; DROP TABLE memory_records_fts; DROP TABLE memory_records;").unwrap();
        old.execute_batch(&MEMORY_SCHEMA.replace("'session', 'daily'", "'session'")).unwrap();
        old.execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        old.pragma_update(None,"user_version",21i64).unwrap();
        old.execute("INSERT INTO memory_records (id,scope,scope_key,title,content,kind,source,pinned,created_at,updated_at,accessed_at,revision) VALUES ('old','global','','Migration','Keep migration knowledge','fact','user',1,1,2,3,4)",[]).unwrap();
        old.execute("INSERT INTO memory_records (id,scope,scope_key,title,content,kind,source,pinned,created_at,updated_at,accessed_at,deleted_at,revision) VALUES ('deleted','global','','Deleted','Forgotten knowledge','fact','user',0,1,2,3,4,5)",[]).unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(db.conn().query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0)).unwrap(),SCHEMA_VERSION);
    let old = db.memory_get("old",false).unwrap().unwrap();
    assert_eq!(old.revision,4);
    assert!(old.pinned);
    assert_eq!(db.memory_search("migration","global","",false,10).unwrap().len(),1);
    assert!(db.memory_get("deleted",false).unwrap().is_none());
    assert_eq!(db.memory_get("deleted",true).unwrap().unwrap().revision,5);
    assert!(migration_backup_path(&path,21).exists());
    let key = daily_memory_key(None,Some("2026-10-13")).unwrap();
    db.memory_save(None,"daily",&key,"Day","Verified daily migration","fact","user",None,false).unwrap();
    assert_eq!(db.memory_search("migration","daily",&key,false,10).unwrap().len(),1);
    assert_eq!(db.conn().query_row("PRAGMA integrity_check",[],|r|r.get::<_,String>(0)).unwrap(),"ok");
}



#[test]
fn memory_directory_reads_across_sessions_without_keywords_and_isolates_scopes() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot","excluded"]})).unwrap();
    let saved = db.execute_memory_tool("memory_save", &json!({"title":"纸质照片整理计划","content":"按年份分类，不按人物分类"}), "pilot", None).unwrap();
    // Reproduce the lexical miss, then prove it does not block directory navigation.
    assert!(db.execute_memory_tool("memory_recall", &json!({"query":"之前怎么处理那些影像 下一步"}), "excluded", None).unwrap().as_array().unwrap().is_empty());
    let private = db.execute_memory_tool("memory_save", &json!({"scope":"session","title":"Private only","content":"Hidden from other sessions"}), "pilot", None).unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let project_key = canonical_project_path(project.to_str().unwrap()).unwrap();
    let other = db.memory_save(None,"project",&project_key,"Project only","Project isolation","fact","user",None,false).unwrap();
    db.execute_memory_tool("memory_save", &json!({"scope":"global","title":"Pending preference","content":"User prefers short answers"}), "pilot", None).unwrap();
    let global = db.memory_save(None,"global","","Confirmed preference","Confirmed by user","preference","user",None,false).unwrap();
    let index = db.execute_memory_tool("memory_list", &json!({}), "excluded", None).unwrap();
    assert_eq!(index["projectAvailable"],false);
    let serialized = index.to_string();
    assert!(serialized.contains(saved["id"].as_str().unwrap()));
    assert!(serialized.contains(&global.id));
    assert!(!serialized.contains(private["id"].as_str().unwrap()));
    assert!(!serialized.contains(&other.id));
    assert!(!serialized.contains("Pending preference"));
    let record = db.execute_memory_tool("memory_get", &json!({"id":saved["id"]}), "excluded", None).unwrap();
    assert_eq!(record["content"],"按年份分类，不按人物分类");
    assert!(db.execute_memory_tool("memory_list", &json!({"view":"directory","scope":"project"}), "excluded", None).is_err());
    db.execute_memory_tool("memory_forget", &json!({"id":saved["id"]}), "pilot", None).unwrap();
    assert!(!db.active_memory_directory("excluded",None,None,0,4).unwrap().to_string().contains(saved["id"].as_str().unwrap()));
    db.conn().execute("UPDATE sessions SET mode='plan' WHERE id='excluded'",[]).unwrap();
    assert!(db.active_memory_directory("excluded",None,None,0,4).is_err());
    db.set_setting("activeMemory", &json!({"enabled":false,"sessionIds":["pilot"]})).unwrap();
    assert!(db.active_memory_directory("pilot",None,None,0,4).is_err());
}

#[test]
fn memory_directory_is_bounded_paginated_and_can_browse_older_dates() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    let today = chrono::Local::now().date_naive();
    for day in 0..8 {
        let date = (today-chrono::Duration::days(day)).to_string();
        for n in 0..7 {
            db.execute_memory_tool("memory_save", &json!({"date":date,"title":format!("記録{n}{}","題".repeat(65)),"content":"日本語の記憶と中文以及notes".repeat(200)}), "pilot", None).unwrap();
        }
    }
    let index = db.active_memory_directory("pilot",None,None,0,4).unwrap();
    assert!(serde_json::to_vec(&index).unwrap().len()<=16_000);
    assert_eq!(index["recentDays"],7);
    assert_eq!(index["truncated"],true);
    let old_date = (today-chrono::Duration::days(7)).to_string();
    assert!(!index.to_string().contains(&old_date));
    let page = db.execute_memory_tool("memory_list", &json!({"view":"directory","scope":"daily","date":old_date,"limit":3}),"pilot",None).unwrap();
    let group = &page["groups"][0];
    assert_eq!(group["total"],7);
    assert_eq!(group["entries"].as_array().unwrap().len(),3);
    assert_eq!(group["nextOffset"],3);
    let next = db.active_memory_directory("pilot",Some("daily"),Some(&old_date),3,3).unwrap();
    for entry in group["entries"].as_array().unwrap() {
        assert!(!next["groups"][0]["entries"].as_array().unwrap().iter().any(|other|other["id"]==entry["id"]));
        assert!(entry["preview"].as_str().unwrap().chars().count()<=120);
        assert!(entry.get("content").is_none());
    }
    let last = db.active_memory_directory("pilot",Some("daily"),Some(&old_date),6,3).unwrap();
    assert_eq!(last["groups"][0]["hasMore"],false);
    assert!(db.active_memory_directory("pilot",Some("daily"),Some("2026-02-30"),0,4).is_err());
}

#[test]
fn memory_management_survives_conversation_deletion() {
    let dir=tempfile::tempdir().unwrap();
    let db=enabled_db(&dir.path().join("pi.sqlite"));
    db.conn().execute("UPDATE sessions SET title='Original name' WHERE id='pilot'",[]).unwrap();
    let daily=db.execute_memory_tool("memory_save",&json!({"title":"Daily fact","content":"A verified fact"}),"pilot",None).unwrap();
    let c=db.memory_candidate_create("pilot","global","","Reply preference","Prefer short replies","preference","agent:pilot",Some(0.8)).unwrap();
    db.conn().execute("UPDATE sessions SET title='Latest name' WHERE id='pilot'",[]).unwrap();
    assert!(crate::sessions::delete_session(&db,"pilot").unwrap());
    assert!(db.memory_candidate_get(&c.id).unwrap().is_some());
    let list=db.memory_manage(&json!({"action":"list"})).unwrap();
    assert_eq!(list["total"],1); assert_eq!(list["candidateTotal"],1);
    assert_eq!(list["sources"][0]["title"],"Latest name");
    assert_eq!(list["sources"][0]["deleted"],true);
    assert!(serde_json::to_string(&crate::notifications::list(&db,false,50).unwrap().0).unwrap().contains("Reply preference"));
    let accepted=db.memory_manage(&json!({"action":"accept","id":c.id})).unwrap();
    assert_eq!(accepted["memory"]["content"],"Prefer short replies");
    assert_eq!(accepted["origin"]["title"],"Latest name");
    assert_eq!(accepted["origin"]["deleted"],true);
    assert!(db.memory_manage(&json!({"action":"accept","id":c.id})).is_err());
    db.set_setting("activeMemory",&json!({"enabled":false,"sessionIds":[]})).unwrap();
    let id=daily["id"].as_str().unwrap();
    let old=db.memory_get(id,true).unwrap().unwrap();
    assert!(db.memory_manage(&json!({"action":"update","id":id,"revision":old.revision+1,"content":"wrong"})).is_err());
    let updated=db.memory_manage(&json!({"action":"update","id":id,"revision":old.revision,"content":"Corrected verified fact"})).unwrap();
    assert_eq!(updated["origin"]["title"],"Latest name");
    db.memory_manage(&json!({"action":"forget","id":id})).unwrap();
    assert_eq!(db.memory_manage(&json!({"scope":"daily"})).unwrap()["total"],0);
    assert_eq!(db.memory_manage(&json!({"scope":"daily","includeDeleted":true})).unwrap()["total"],1);
    assert!(db.memory_manage(&json!({"action":"restore","id":id})).unwrap()["memory"].is_object());
    assert!(db.execute_memory_tool("memory_get",&json!({"id":id}),"excluded",None).is_err());
}

#[test]
fn memory_management_paginates_and_filters_without_live_sessions() {
    let dir=tempfile::tempdir().unwrap(); let db=enabled_db(&dir.path().join("pi.sqlite"));
    for i in 0..55 { db.memory_save(None,"global","",&format!("Record {i}"),&format!("Content {i}"),"fact","agent:pilot",None,false).unwrap(); }
    assert_eq!(db.memory_manage(&json!({})).unwrap()["memories"].as_array().unwrap().len(),50);
    assert_eq!(db.memory_manage(&json!({"offset":50})).unwrap()["memories"].as_array().unwrap().len(),5);
    assert_eq!(db.memory_manage(&json!({"sourceSessionId":"excluded"})).unwrap()["total"],0);
    assert_eq!(db.memory_manage(&json!({"query":"Record 54"})).unwrap()["total"],1);
    assert_eq!(db.memory_manage(&json!({"scope":"project"})).unwrap()["total"],0);
}

#[test]
fn memory_management_v22_migration_preserves_pending_and_confirmed_origins() {
    let dir=tempfile::tempdir().unwrap(); let path=dir.path().join("pi.sqlite"); let db=enabled_db(&path);
    db.conn().execute("UPDATE sessions SET title='Migration source' WHERE id='pilot'",[]).unwrap();
    let a=db.memory_candidate_create("pilot","global","","Existing preference","A retained preference","preference","agent:pilot",None).unwrap();
    db.memory_candidate_resolve("pilot",&a.id,true,None,None,None,None,"").unwrap();
    let p=db.memory_candidate_create("pilot","global","","Pending preference","A pending preference","preference","agent:pilot",None).unwrap();
    // Recreate the exact old candidate schema, retaining rows and the old FK.
    let sql:String=db.conn().query_row("SELECT sql FROM sqlite_master WHERE name='memory_candidates'",[],|r|r.get(0)).unwrap();
    db.conn().execute_batch("DROP TRIGGER memory_candidate_origin; DROP TRIGGER memory_record_origin; DROP TRIGGER memory_confirmation_origin; DROP TRIGGER memory_origin_before_session_delete; DROP TABLE memory_origins; CREATE TEMP TABLE old_candidates AS SELECT * FROM memory_candidates; DROP TABLE memory_candidates;").unwrap();
    db.conn().execute_batch(&sql.replace("session_id  TEXT NOT NULL", "session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE")).unwrap();
    db.conn().execute_batch("INSERT INTO memory_candidates SELECT * FROM old_candidates; DROP TABLE old_candidates; PRAGMA user_version=22;").unwrap();
    drop(db);
    let migrated=Database::open(&path).unwrap();
    assert_eq!(migrated.conn().query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0)).unwrap(),SCHEMA_VERSION);
    crate::sessions::delete_session(&migrated,"pilot").unwrap();
    let all=migrated.memory_manage(&json!({})).unwrap(); assert_eq!(all["total"],1); assert_eq!(all["candidateTotal"],1);
    assert_eq!(all["origins"][0]["title"],"Migration source");
    assert_eq!(migrated.memory_candidate_get(&p.id).unwrap().unwrap().status,"pending");
    assert!(migrated.memory_manage(&json!({"action":"accept","id":p.id})).unwrap()["memory"].is_object());
}

#[test]
fn assistant_memory_is_independent_isolated_durable_and_revocable() {
    let root = std::env::var_os("PI_SCRATCH_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let path = dir.path().join("assistant-memory.sqlite");
    let id;
    {
        let db = enabled_db(&path);
        crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
        crate::assistant_identity::register(&db, "excluded").unwrap();
        db.set_setting("activeMemory", &json!({"enabled":false,"sessionIds":[]})).unwrap();
        assert!(db.active_memory_allowed("excluded").unwrap());
        assert!(!db.active_memory_allowed("pilot").unwrap());
        let args = json!({"title":"Verified project update", "content":"AsterDesk: task abc reported tests passed; review still pending", "scope":"daily"});
        let saved = db.execute_memory_tool("memory_save", &args, "excluded", None).unwrap();
        id = saved["id"].as_str().unwrap().to_string();
        assert!(saved["scopeKey"].as_str().unwrap().contains("assistant-memory:excluded"));
        let again = db.execute_memory_tool("memory_save", &args, "excluded", None).unwrap();
        assert_eq!(saved["id"], again["id"]);
        assert!(db.execute_memory_tool("memory_save", &json!({"title":"Commitment","content":"Ask before architecture changes","scope":"session"}), "excluded", None).is_ok());
        assert!(db.execute_memory_tool("memory_save", &json!({"title":"No project","content":"no implicit project write","scope":"project"}), "excluded", None).is_err());
        db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"]})).unwrap();
        assert!(db.execute_memory_tool("memory_get", &json!({"id":id}), "pilot", None).is_err());
        assert!(!db.active_memory_directory("pilot", None, None, 0, 20).unwrap().to_string().contains("Verified project update"));
        assert!(db.active_memory_directory("excluded", None, None, 0, 20).unwrap().to_string().contains("Verified project update"));
    }
    let db = Database::open(&path).unwrap();
    crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
    assert!(db.execute_memory_tool("memory_get", &json!({"id":id}), "excluded", None).is_ok());
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantEnabled":false})).unwrap();
    assert!(db.active_memory_allowed("pilot").unwrap());
    assert!(db.execute_memory_tool("memory_get", &json!({"id":id}), "excluded", None).is_err());
    assert!(db.active_memory_directory("excluded", None, None, 0, 20).is_err());
    assert!(db.memory_get(&id, false).unwrap().is_some());
}

#[test]
fn assistant_cross_project_grant_is_read_only_bounded_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("pi.sqlite"));
    crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let saved = db.execute_memory_tool("memory_save", &json!({
        "title":"ProjectFingerprint", "content":format!("ProjectFingerprint {}", "verified ".repeat(200)),
        "scope":"project"
    }), "pilot", project.to_str()).unwrap();
    let id = json!({"id":saved["id"]});
    let query = json!({"query":"ProjectFingerprint"});
    assert!(db.execute_memory_tool("memory_get", &id, "excluded", None).is_err());
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true})).unwrap();
    let results = db.execute_memory_tool("memory_recall", &query, "excluded", None).unwrap();
    assert_eq!(results[0]["id"], saved["id"]);
    assert!(results[0]["preview"].as_str().unwrap().chars().count() <= 600);
    assert!(results[0].get("content").is_none());
    assert_eq!(db.execute_memory_tool("memory_get", &id, "excluded", None).unwrap()["content"], saved["content"]);
    for tool in ["memory_update","memory_forget","memory_restore"] {
        assert!(db.execute_memory_tool(tool, &id, "excluded", None).is_err());
    }
    assert!(db.execute_memory_tool("memory_get", &id, "pilot", None).is_err());
    assert!(!db.execute_memory_tool("memory_recall", &query, "pilot", None).unwrap().to_string().contains("ProjectFingerprint"));
    assert!(db.execute_memory_tool("memory_search", &json!({"query":"ProjectFingerprint","date":"2026-02-30"}), "excluded", None).is_err());
    let dated = db.execute_memory_tool("memory_save", &json!({"title":"DatedFingerprint","content":"DatedFingerprint verified","date":"2026-10-13"}), "pilot", project.to_str()).unwrap();
    let matches = db.execute_memory_tool("memory_search", &json!({"query":"DatedFingerprint","date":"2026-10-13","limit":1}), "excluded", None).unwrap();
    assert_eq!(matches.as_array().unwrap().len(), 1);
    assert_eq!(matches[0]["id"], dated["id"]);
    db.memory_forget(saved["id"].as_str().unwrap()).unwrap();
    assert!(db.execute_memory_tool("memory_get", &id, "excluded", None).is_err());
    assert!(db.execute_memory_tool("memory_recall", &query, "excluded", None).unwrap().as_array().unwrap().is_empty());
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false})).unwrap();
    assert!(db.execute_memory_tool("memory_get", &json!({"id":dated["id"]}), "excluded", None).is_err());
}


#[test]
fn handoff_update_preserves_one_record_and_rejects_stale_progress() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("progress.sqlite"));
    let initial = db.execute_memory_tool("memory_save", &json!({"title":"Handoff: progress fixture",
        "content":"Status: partial; Done: parser; Verified: unit tests; Remaining: integration; Blockers: sandbox; Pending user decisions: acceptance; Next step: obtain sandbox; Observed time: initial"}), "pilot", None).unwrap();
    let updated = db.execute_memory_tool("memory_update", &json!({"id":initial["id"],"expectedRevision":initial["revision"],
        "content":"Status: partial; Done: parser and integration; Verified: unit and integration tests; Remaining: user acceptance; Blockers: none; Pending user decisions: acceptance; Next step: wait for user; Observed time: later"}), "pilot", None).unwrap();
    assert_eq!(updated["id"], initial["id"]);
    assert_eq!(updated["revision"].as_i64().unwrap(), initial["revision"].as_i64().unwrap()+1);
    assert!(db.execute_memory_tool("memory_update", &json!({"id":initial["id"],"expectedRevision":initial["revision"],"content":"Status: completed"}), "pilot", None).is_err());
    let saved = db.execute_memory_tool("memory_get", &json!({"id":initial["id"]}), "pilot", None).unwrap();
    assert!(saved["content"].as_str().unwrap().contains("Remaining: user acceptance"));
    assert!(!saved["content"].as_str().unwrap().contains("Blockers: sandbox"));
    let records = db.execute_memory_tool("memory_list", &json!({"scope":"daily"}), "pilot", None).unwrap();
    assert_eq!(records.as_array().unwrap().len(),1);
}

#[test]
fn assistant_directory_is_opt_in_paginated_metadata_not_progress() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("directory.sqlite"));
    crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
    crate::assistant_identity::register(&db,"excluded").unwrap();
    let args=json!({"sessionQuery":"Directory fixture"});
    assert!(db.assistant_session_summaries("excluded",&args).is_err());
    for n in 0..25 {
        crate::sessions::create_session(&db,Some(format!("Directory fixture {n}")),None,None,None,None).unwrap();
    }
    db.set_setting("activeMemory",&json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true})).unwrap();
    assert!(db.assistant_session_summaries("pilot",&args).is_err());
    assert_eq!(db.active_memory_directory("excluded",None,None,0,4).unwrap()["assistantCrossProjectRead"],true);
    let first=db.assistant_session_summaries("excluded",&args).unwrap();
    assert_eq!(first["sessions"].as_array().unwrap().len(),20);
    assert_eq!(first["hasMore"],true);
    assert_eq!(first["nextOffset"],20);
    let second=db.assistant_session_summaries("excluded",&json!({"sessionQuery":"Directory fixture","offset":20})).unwrap();
    assert_eq!(second["sessions"].as_array().unwrap().len(),5);
    assert_eq!(second["hasMore"],false);
    for entry in first["sessions"].as_array().unwrap() {
        assert!(entry.get("content").is_none());
        assert!(entry.get("messages").is_none());
        assert!(entry.get("completed").is_none());
        assert!(!second["sessions"].as_array().unwrap().iter().any(|e|e["sessionId"]==entry["sessionId"]));
    }
    db.set_setting("activeMemory",&json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false})).unwrap();
    assert!(db.assistant_session_summaries("excluded",&args).is_err());
}


#[test]
fn assistant_search_shares_full_text_matching_and_keeps_read_boundaries() {
    let root = std::env::var_os("PI_SCRATCH_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let project = dir.path().join("agent-memory");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("search.sqlite"));
    crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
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
    let queries = ["AsterDesk pending", "agent-memory dialogs", "记忆 检索", "AsterDesk OR missing", "\"AsterDesk\" pending"];
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true})).unwrap();
    for query in queries {
        let args = json!({"query":query,"scope":"daily","date":"2026-10-27","limit":50,"includeGlobal":false});
        let ordinary = db.execute_memory_tool("memory_search", &args, "pilot", project.to_str()).unwrap();
        let expected: Vec<_> = ordinary.as_array().unwrap().iter().map(|row| row["id"].clone()).collect();
        if !query.contains("missing") { assert_eq!(expected, vec![recent["id"].clone()], "ordinary query: {query}"); }
        for tool in ["memory_search", "memory_recall"] {
            let assistant = db.execute_memory_tool(tool, &args, "excluded", None).unwrap();
            let actual: Vec<_> = assistant.as_array().unwrap().iter().map(|row| row["id"].clone()).collect();
            assert_eq!(actual, expected, "{tool} query: {query}");
            for row in assistant.as_array().unwrap() {
                assert!(row.get("content").is_none());
                assert!(row["preview"].as_str().unwrap().chars().count() <= 600);
            }
        }
    }
    // Compare result ordering, not just membership, with the ordinary engine.
    for (title, content) in [("RankingFingerprint pending", "short".to_string()),
        ("Long ranking fixture", format!("RankingFingerprint pending {}", "detail ".repeat(80)))] {
        db.execute_memory_tool("memory_save", &json!({"title":title,"content":content,"scope":"project"}), "pilot", project.to_str()).unwrap();
    }
    for limit in [1, 50] {
        let args = json!({"query":"RankingFingerprint pending","scope":"project","includeGlobal":false,"limit":limit});
        let ordinary = db.execute_memory_tool("memory_search", &args, "pilot", project.to_str()).unwrap();
        let expected: Vec<_> = ordinary.as_array().unwrap().iter().map(|row| row["id"].clone()).collect();
        assert_eq!(expected.len(), if limit == 1 { 1 } else { 2 });
        for tool in ["memory_search", "memory_recall"] {
            let result = db.execute_memory_tool(tool, &args, "excluded", None).unwrap();
            let actual: Vec<_> = result.as_array().unwrap().iter().map(|row| row["id"].clone()).collect();
            assert_eq!(actual, expected, "ranking: {tool}");
        }
    }
    // Date/scope filtering and the result cap still apply to cross-project reads.
    let args = json!({"query":"AsterDesk pending","scope":"daily","limit":1});
    let result = db.execute_memory_tool("memory_search", &args, "excluded", None).unwrap();
    assert_eq!(result.as_array().unwrap().len(), 1);
    let old_only = db.execute_memory_tool("memory_search", &json!({"query":"AsterDesk pending","scope":"daily","date":"2026-10-26"}), "excluded", None).unwrap();
    assert_eq!(old_only[0]["id"], old["id"]);
    let project_only = db.execute_memory_tool("memory_search", &json!({"query":"AsterDesk boundary","scope":"project"}), "excluded", None).unwrap();
    assert_eq!(project_only[0]["id"], foreign["id"]);
    assert!(db.execute_memory_tool("memory_update", &json!({"id":recent["id"],"content":"unauthorized"}), "excluded", None).is_err());
    db.memory_forget(recent["id"].as_str().unwrap()).unwrap();
    let remaining = db.execute_memory_tool("memory_search", &json!({"query":"agent-memory dialogs"}), "excluded", None).unwrap();
    assert!(remaining.as_array().unwrap().iter().all(|row| row["id"] != recent["id"]));
    assert!(!remaining.as_array().unwrap().is_empty()); // Other undeleted partial matches remain valid.
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false})).unwrap();
    assert!(db.execute_memory_tool("memory_search", &args, "excluded", None).unwrap().as_array().unwrap().is_empty());
    assert!(db.execute_memory_tool("memory_get", &json!({"id":foreign["id"]}), "excluded", None).is_err());
}


#[test]
fn assistant_directory_browses_authorized_scopes_and_revokes_cleanly() {
    let root = std::env::var_os("PI_SCRATCH_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = enabled_db(&dir.path().join("directory.sqlite"));
    crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let today = chrono::Local::now().date_naive().to_string();
    let first = db.execute_memory_tool("memory_save", &json!({"title":"Current nonproject handoff", "content":"Latest release; user acceptance pending", "date":today}), "pilot", None).unwrap();
    let second = db.execute_memory_tool("memory_save", &json!({"title":"Other recent handoff", "content":"Other pending review", "date":today}), "pilot", None).unwrap();
    let old = db.execute_memory_tool("memory_save", &json!({"title":"Older handoff", "content":"Older status", "date":"2020-01-02"}), "pilot", None).unwrap();
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true})).unwrap();
    let directory = db.active_memory_directory("excluded", None, None, 0, 4).unwrap();
    assert_eq!(directory["assistantCrossProjectRead"], true);
    let group = directory["groups"].as_array().unwrap().iter().find(|g| g["scope"] == "daily" && g["date"] == today).unwrap();
    assert_eq!(group["total"], 2);
    assert!(group["entries"].as_array().unwrap().iter().any(|e| e["id"] == first["id"]));
    assert!(!directory.to_string().contains(old["id"].as_str().unwrap()));
    for entry in group["entries"].as_array().unwrap() { assert!(entry.get("content").is_none()); }
    let page = db.execute_memory_tool("memory_list", &json!({"view":"directory","scope":"daily","date":today,"limit":1}), "excluded", None).unwrap();
    assert_eq!(page["groups"][0]["hasMore"], true);
    assert_eq!(page["groups"][0]["nextOffset"], 1);
    let next = db.active_memory_directory("excluded", Some("daily"), Some(&today), 1, 1).unwrap();
    assert_ne!(page["groups"][0]["entries"][0]["id"], next["groups"][0]["entries"][0]["id"]);
    assert_eq!(next["groups"][0]["hasMore"], false);
    assert_eq!(db.active_memory_directory("excluded", Some("daily"), Some("2020-01-02"), 0, 4).unwrap()["groups"][0]["entries"][0]["id"], old["id"]);
    assert!(db.execute_memory_tool("memory_get", &json!({"id":first["id"]}), "excluded", None).is_ok());
    assert!(db.execute_memory_tool("memory_update", &json!({"id":first["id"],"content":"forbidden"}), "excluded", None).is_err());
    db.memory_forget(second["id"].as_str().unwrap()).unwrap();
    assert_eq!(db.active_memory_directory("excluded", Some("daily"), Some(&today), 0, 4).unwrap()["groups"][0]["total"], 1);
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false})).unwrap();
    assert_eq!(db.active_memory_directory("excluded", Some("daily"), Some(&today), 0, 4).unwrap()["groups"][0]["total"], 0);
    assert!(db.execute_memory_tool("memory_get", &json!({"id":first["id"]}), "excluded", None).is_err());
    assert_eq!(db.active_memory_directory("pilot", Some("daily"), Some(&today), 0, 4).unwrap()["groups"][0]["total"], 1);
}


#[test]
fn memory_search_relaxes_only_empty_conjunctions() {
    let root = std::env::var_os("PI_SCRATCH_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = enabled_db(&dir.path().join("fallback.sqlite"));
    for (title, content, query) in [
        ("Orchid", "Watering schedule verified", "Orchid watering missingword"),
        ("Invoice", "Receipt review pending", "Invoice receipt unavailableword"),
        ("Recipe", "Sourdough starter instructions", "sourdough recipe absentword"),
        ("旅行", "行程 车票 已确认", "旅行 车票 无此词"),
        ("Build-check", "Compiler verification complete", "build-check compiler nonexistentword"),
    ] {
        let saved = db.execute_memory_tool("memory_save", &json!({"title":title,"content":content}), "pilot", None).unwrap();
        let args = json!({"query":query,"scope":"daily","includeGlobal":false});
        let results = db.execute_memory_tool("memory_search", &args, "pilot", None).unwrap();
        assert_eq!(results[0]["id"], saved["id"], "{query}");
        let recalled = db.execute_memory_tool("memory_recall", &json!({"query":query}), "pilot", None).unwrap();
        assert!(recalled.as_array().unwrap().iter().any(|r| r["id"] == saved["id"]), "recall: {query}");
    }
    let partial = db.execute_memory_tool("memory_save", &json!({"title":"Orchid notes","content":"Repot annually"}), "pilot", None).unwrap();
    let strict = db.execute_memory_tool("memory_search", &json!({"query":"Orchid watering","scope":"daily","includeGlobal":false}), "pilot", None).unwrap();
    assert_eq!(strict.as_array().unwrap().len(), 1);
    assert_ne!(strict[0]["id"], partial["id"]);
    let limited = db.execute_memory_tool("memory_search", &json!({"query":"Orchid missingword","scope":"daily","includeGlobal":false,"limit":1}), "pilot", None).unwrap();
    assert_eq!(limited.as_array().unwrap().len(), 1);
    for query in ["unseenword otherunseenword", "\"\"", "--- !!!", "NOT OR NEAR"] {
        let results = db.execute_memory_tool("memory_search", &json!({"query":query,"scope":"daily","includeGlobal":false}), "pilot", None).unwrap();
        assert!(results.as_array().unwrap().is_empty(), "{query}");
    }
    for query in ["Orchid Orchid absentword", "\"Orchid\" absentword", "Orchid OR absentword"] {
        let results = db.execute_memory_tool("memory_search", &json!({"query":query,"scope":"daily","includeGlobal":false}), "pilot", None).unwrap();
        assert!(!results.as_array().unwrap().is_empty(), "literal query: {query}");
    }
    let long_query = (0..16).map(|n| format!("unseen{n}")).collect::<Vec<_>>().join(" ") + " Orchid";
    assert!(db.execute_memory_tool("memory_search", &json!({"query":long_query,"scope":"daily","includeGlobal":false}), "pilot", None).unwrap().as_array().unwrap().is_empty());
}

#[test]
fn memory_search_fallback_preserves_authorized_filters() {
    let root = std::env::var_os("PI_SCRATCH_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = enabled_db(&dir.path().join("fallback-boundaries.sqlite"));
    let project = dir.path().join("foreign");
    std::fs::create_dir_all(&project).unwrap();
    crate::assistant_identity::initialize(db.conn(), dir.path()).unwrap();
    crate::assistant_identity::register(&db, "excluded").unwrap();
    let saved = db.execute_memory_tool("memory_save", &json!({"title":"Orchid","content":"Watering schedule","date":"2020-01-02"}), "pilot", project.to_str()).unwrap();
    let args = json!({"query":"Orchid absentword","scope":"daily","date":"2020-01-02","includeGlobal":false});
    assert!(db.execute_memory_tool("memory_search", &args, "pilot", None).unwrap().as_array().unwrap().is_empty());
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true})).unwrap();
    for tool in ["memory_search", "memory_recall"] {
        let results = db.execute_memory_tool(tool, &args, "excluded", None).unwrap();
        assert_eq!(results.as_array().unwrap().len(), 1);
        assert_eq!(results[0]["id"], saved["id"]);
        let mut different = args.clone(); different["date"] = json!("2020-01-03");
        assert!(db.execute_memory_tool(tool, &different, "excluded", None).unwrap().as_array().unwrap().is_empty());
        different = args.clone(); different["scope"] = json!("project");
        assert!(db.execute_memory_tool(tool, &different, "excluded", None).unwrap().as_array().unwrap().is_empty());
    }
    assert!(db.execute_memory_tool("memory_update", &json!({"id":saved["id"],"content":"forbidden"}), "excluded", None).is_err());
    db.memory_forget(saved["id"].as_str().unwrap()).unwrap();
    assert!(db.execute_memory_tool("memory_search", &args, "excluded", None).unwrap().as_array().unwrap().is_empty());
    db.memory_restore(saved["id"].as_str().unwrap()).unwrap();
    db.set_setting("activeMemory", &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":false})).unwrap();
    for tool in ["memory_search", "memory_recall"] {
        assert!(db.execute_memory_tool(tool, &args, "excluded", None).unwrap().as_array().unwrap().is_empty());
    }
}
