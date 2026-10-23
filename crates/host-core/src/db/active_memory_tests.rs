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
        old.pragma_update(None,"user_version",21i64).unwrap();
        old.execute("INSERT INTO memory_records (id,scope,scope_key,title,content,kind,source,pinned,created_at,updated_at,accessed_at,revision) VALUES ('old','global','','Migration','Keep migration knowledge','fact','user',1,1,2,3,4)",[]).unwrap();
        old.execute("INSERT INTO memory_records (id,scope,scope_key,title,content,kind,source,pinned,created_at,updated_at,accessed_at,deleted_at,revision) VALUES ('deleted','global','','Deleted','Forgotten knowledge','fact','user',0,1,2,3,4,5)",[]).unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(db.conn().query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0)).unwrap(),22);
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
