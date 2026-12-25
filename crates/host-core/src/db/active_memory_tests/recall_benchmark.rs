use super::*;
use serde_json::json;

/// Offline recall benchmark covering realistic Chinese, mixed CJK+English,
/// short 2-char CJK words, paraphrased unspaced queries, topic keys, and
/// bilingual aliases across hot and cold memory layers.
#[test]
fn cjk_and_mixed_language_recall_benchmark() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("recall-bench.sqlite"));

    let cua = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-12-03",
                "topicKey": "asterdesk/cua-background-input",
                "status": "active",
                "projectTag": "AsterDesk",
                "title": "AsterDesk CUA 抢鼠标根因与 Slipwing 评估",
                "content": "抢鼠标的根因是插件输入层强制前台走SendInput，正解是优先UIA ValuePattern与PostMessage后台通道，Slipwing只作参考。"
            }),
            "pilot",
            None,
        )
        .unwrap();

    let iphone = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-12-02",
                "topicKey": "asterdesk/iphone-client",
                "status": "waiting",
                "projectTag": "AsterDesk",
                "title": "iPhone客户端方案评审结论",
                "content": "Capacitor外壳与TLS/ATS阶段顺序错位，origin白名单需前移，目前方案审完未动代码。"
            }),
            "pilot",
            None,
        )
        .unwrap();

    let memory_v2 = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-11-10",
                "topicKey": "asterdesk/memory-v2",
                "status": "done",
                "projectTag": "AsterDesk",
                "title": "跨会话结构化记忆v27迁移已落地",
                "content": "新增topicKey去重、热冷分层与全日期召回，新会话默认开启记忆。"
            }),
            "pilot",
            None,
        )
        .unwrap();

    let worktree_rule = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-11-05",
                "topicKey": "ref/git-isolation",
                "status": "reference",
                "title": "Git worktree isolation rule",
                "content": "Every agent task uses a dedicated branch and worktree; never edit main directly."
            }),
            "pilot",
            None,
        )
        .unwrap();

    let theme = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-12-04",
                "topicKey": "asterdesk/aurora-theme",
                "status": "done",
                "projectTag": "AsterDesk",
                "title": "极光风景主题插件与壁纸玻璃质感",
                "content": "修复极光丝带吞点击问题，深色壁纸保持磨砂质感，快捷键配置保持不变。"
            }),
            "pilot",
            None,
        )
        .unwrap();

    let cases: Vec<(&str, &str, &str)> = vec![
        // 1. Unspaced Chinese substrings inside long Chinese sentences
        ("unspaced-cjk-1", "抢鼠标", cua["id"].as_str().unwrap()),
        ("unspaced-cjk-2", "后台通道", cua["id"].as_str().unwrap()),
        ("unspaced-cjk-3", "强制前台", cua["id"].as_str().unwrap()),
        ("unspaced-cjk-4", "极光丝带", theme["id"].as_str().unwrap()),
        // 2. 2-character Chinese nouns (trigram FTS5 fails these; CJK bigrams pass)
        ("cjk-2char-1", "鼠标", cua["id"].as_str().unwrap()),
        ("cjk-2char-2", "壁纸", theme["id"].as_str().unwrap()),
        ("cjk-2char-3", "记忆", memory_v2["id"].as_str().unwrap()),
        // 3. Mixed CJK + English without spaces
        ("mixed-1", "CUA抢鼠标", cua["id"].as_str().unwrap()),
        ("mixed-2", "iPhone客户端", iphone["id"].as_str().unwrap()),
        ("mixed-3", "v27迁移", memory_v2["id"].as_str().unwrap()),
        ("mixed-4", "Slipwing参考", cua["id"].as_str().unwrap()),
        // 4. Natural unspaced Chinese multi-word phrasing
        (
            "natural-cjk-1",
            "后台点击抢鼠标怎么解决",
            cua["id"].as_str().unwrap(),
        ),
        (
            "natural-cjk-2",
            "跨会话记忆默认开启",
            memory_v2["id"].as_str().unwrap(),
        ),
        // 5. Hyphenated / slashed topic keys & technical terms
        ("topic-key-1", "cua-background", cua["id"].as_str().unwrap()),
        (
            "topic-key-2",
            "UIA PostMessage",
            cua["id"].as_str().unwrap(),
        ),
        ("topic-key-3", "TLS ATS", iphone["id"].as_str().unwrap()),
        // 6. Cold storage cards across older dates
        (
            "cold-ref-1",
            "工作树隔离",
            worktree_rule["id"].as_str().unwrap(),
        ),
        ("cold-done-1", "热冷分层", memory_v2["id"].as_str().unwrap()),
        // 7. Bilingual cross-term alias recall
        (
            "alias-zh-to-en",
            "工作树",
            worktree_rule["id"].as_str().unwrap(),
        ),
        ("alias-en-to-zh", "shortcut", theme["id"].as_str().unwrap()),
        (
            "alias-en-to-zh-2",
            "wallpaper",
            theme["id"].as_str().unwrap(),
        ),
    ];

    for (label, query, expected_id) in cases {
        let recalled = db
            .execute_memory_tool("memory_recall", &json!({ "query": query }), "pilot", None)
            .unwrap();
        let arr = recalled.as_array().unwrap();
        assert!(
            !arr.is_empty(),
            "[{label}] query={query:?} returned 0 results"
        );
        let top_ids: Vec<&str> = arr
            .iter()
            .take(3)
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert!(
            top_ids.contains(&expected_id),
            "[{label}] query={query:?} expected {expected_id} in top 3, got {top_ids:?}"
        );
    }
}

#[test]
fn cjk_and_alias_search_strictly_respects_partitions_dates_and_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let project_a = dir.path().join("repo-a");
    let project_b = dir.path().join("repo-b");
    std::fs::create_dir_all(&project_a).unwrap();
    std::fs::create_dir_all(&project_b).unwrap();
    let db = enabled_db(&dir.path().join("recall-isolation.sqlite"));
    crate::assistant_identity::register(&db, "excluded").unwrap();

    let secret_a = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-12-03",
                "title": "项目A抢鼠标与工作树方案",
                "content": "仅属于项目A的后台点击与worktree结论。"
            }),
            "pilot",
            project_a.to_str(),
        )
        .unwrap();

    // Project B and non-project session must NEVER see Project A via CJK or alias search.
    for query in ["抢鼠标", "CUA抢鼠标", "worktree", "工作树"] {
        let from_b = db
            .execute_memory_tool(
                "memory_recall",
                &json!({ "query": query }),
                "pilot",
                project_b.to_str(),
            )
            .unwrap();
        assert!(
            from_b.as_array().unwrap().is_empty(),
            "project B leaked record on query={query:?}"
        );
        let from_none = db
            .execute_memory_tool("memory_recall", &json!({ "query": query }), "pilot", None)
            .unwrap();
        assert!(
            from_none.as_array().unwrap().is_empty(),
            "non-project leaked record on query={query:?}"
        );
    }

    // Assistant cross-project read respects date filter and soft-deletion.
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["pilot"],"assistantCrossProjectRead":true}),
    )
    .unwrap();
    let hit = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"抢鼠标","scope":"daily","date":"2026-12-03"}),
            "excluded",
            None,
        )
        .unwrap();
    assert_eq!(hit.as_array().unwrap().len(), 1);
    assert_eq!(hit[0]["id"], secret_a["id"]);

    let wrong_date = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"抢鼠标","scope":"daily","date":"2026-12-04"}),
            "excluded",
            None,
        )
        .unwrap();
    assert!(wrong_date.as_array().unwrap().is_empty());

    db.memory_forget(secret_a["id"].as_str().unwrap()).unwrap();
    let deleted = db
        .execute_memory_tool(
            "memory_search",
            &json!({"query":"抢鼠标","scope":"daily","date":"2026-12-03"}),
            "excluded",
            None,
        )
        .unwrap();
    assert!(deleted.as_array().unwrap().is_empty());
}

#[test]
fn hot_directory_prioritizes_pinned_active_and_structured_project_cards() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("asterdesk");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("hot-dir.sqlite"));
    let project_id = 1i64;
    db.conn()
        .execute(
            "INSERT INTO projects (id, path, name, created_at, last_opened_at) VALUES (?1, ?2, 'asterdesk', 1, 1)",
            params![project_id, project.to_string_lossy().as_ref()],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE sessions SET project_id = ?1 WHERE id = 'pilot'",
            params![project_id],
        )
        .unwrap();

    let waiting = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "project",
                "topicKey": "asterdesk/waiting-item",
                "status": "waiting",
                "title": "Waiting card",
                "content": "Blocked waiting on review."
            }),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    let active_topic = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "project",
                "topicKey": "asterdesk/active-item",
                "status": "active",
                "title": "Active topic card",
                "content": "Currently executing."
            }),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    let pinned = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "project",
                "status": "waiting",
                "pinned": true,
                "title": "Pinned constraint",
                "content": "Always keep SQLite owned by host-core."
            }),
            "pilot",
            project.to_str(),
        )
        .unwrap();

    // Add 3 extra ad-hoc active cards so project group has 6 total hot cards.
    for idx in 0..3 {
        db.execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "project",
                "status": "active",
                "title": format!("Adhoc note {idx}"),
                "content": format!("Extra project fact {idx}.")
            }),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    }

    let directory = db
        .active_memory_directory("pilot", None, None, 0, 6)
        .unwrap();
    let project_group = directory["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["scope"] == "project")
        .unwrap();
    let entries = project_group["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 6);
    // Pinned card first, then active structured topic card ahead of ad-hoc and waiting cards.
    assert_eq!(entries[0]["id"], pinned["id"]);
    assert_eq!(entries[1]["id"], active_topic["id"]);
    assert_eq!(entries.last().unwrap()["id"], waiting["id"]);
}

#[test]
fn memory_management_ui_search_uses_cjk_mixed_script_and_alias_matching() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("manage-search.sqlite"));

    let slipwing = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "topicKey": "asterdesk/cua-background-input",
                "projectTag": "AsterDesk",
                "title": "Slipwing 后台操作实测：不抢鼠标，launch 会抢前台",
                "content": "desktop.click 用控件名走后台，不抢鼠标。"
            }),
            "pilot",
            None,
        )
        .unwrap();
    let music = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "projectTag": "AsterDesk",
                "title": "网易云切歌：background 点击 \"next\" 控件可用，{x,y} 点击不行",
                "content": "后台通过控件名切歌稳定。"
            }),
            "pilot",
            None,
        )
        .unwrap();
    let view_image = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "status": "done",
                "projectTag": "AsterDesk",
                "title": "ViewImage 修复已合入 main，历史坏图已清理",
                "content": "提交前校验图片格式。"
            }),
            "pilot",
            None,
        )
        .unwrap();
    let edge = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "projectTag": "AsterDesk",
                "title": "原版 Slipwing 接 Edge CDP 跑通小红书（19223）",
                "content": "CDP 调试端口可用。"
            }),
            "pilot",
            None,
        )
        .unwrap();

    for (query, expected_id) in [
        ("CUA抢鼠标", slipwing["id"].as_str().unwrap()),
        ("Slipwing抢鼠标", slipwing["id"].as_str().unwrap()),
        ("ViewImage坏图", view_image["id"].as_str().unwrap()),
        ("小红书Edge", edge["id"].as_str().unwrap()),
        ("网易云后台", music["id"].as_str().unwrap()),
        ("background", music["id"].as_str().unwrap()),
    ] {
        let res = db
            .memory_manage(&json!({"action": "list", "query": query}))
            .unwrap();
        let ids: Vec<&str> = res["memories"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        assert!(
            ids.contains(&expected_id),
            "UI search query={query:?} expected {expected_id}, got {ids:?}"
        );
    }
}

#[test]
fn recall_ranking_keeps_specific_plugin_matches_ahead_of_generic_terms() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("plugin-ranking.sqlite"));
    let save = |title: &str, content: &str, tag: &str| {
        db.execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily", "date": "2026-12-25", "status": "waiting",
                "title": title, "content": content, "projectTag": tag,
            }),
            "pilot",
            None,
        )
        .unwrap()["id"]
            .clone()
    };
    let bots = save(
        "机器人互相提醒",
        "qq-channel and companion-bots",
        "companion-bots",
    );
    let orb = save("Companion Orb", "QQ automatic replies", "companion-orb");
    for i in 0..6 {
        save(
            &format!("冬夜主题插件 {i}"),
            "Window colors and snow",
            "desktop",
        );
        save(&format!("Theme {i}"), "插件", "desktop");
    }
    let query = "陪伴插件 大肥鱼的家 Companion Orb QQ 插件 OneBot NapCat QQ 仓库 路径 插件名称";
    let recall = |query: &str| {
        db.execute_memory_tool(
            "memory_recall",
            &json!({"query":query,"limit":5}),
            "pilot",
            None,
        )
        .unwrap()
    };
    let hits = recall(query);
    let rows = hits.as_array().unwrap();
    assert_eq!(rows.len(), 5);
    for id in [&bots, &orb] {
        assert!(
            rows[..2].iter().any(|row| &row["id"] == id),
            "{:?}",
            rows.iter()
                .map(|row| (&row["title"], &row["relevance"]))
                .collect::<Vec<_>>()
        );
    }
    assert_eq!(recall("Companion Orb")[0]["id"], orb);
    assert_eq!(recall("companion orb")[0]["id"], orb);
    assert_eq!(recall("companion-bots")[0]["id"], bots);
}

#[test]
fn recall_ranking_preserves_bm25_order_and_lexical_field_strength() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("ranking.sqlite"));
    for (title, content) in [
        ("quasar quasar quasar", "星云亮度"),
        ("quasar", "A longer note about the same astronomy object"),
        ("星云观测", "Telescope alignment"),
        ("Outside", "Unrelated orchard"),
        ("Packing", "Unrelated travel"),
        ("Cooking", "Unrelated kitchen"),
    ] {
        db.execute_memory_tool(
            "memory_save",
            &json!({"scope":"daily", "title":title, "content":content}),
            "pilot",
            None,
        )
        .unwrap();
    }
    for (query, expected) in [("quasar", "quasar quasar quasar"), ("星云", "星云观测")] {
        let rows = db
            .execute_memory_tool("memory_recall", &json!({"query":query}), "pilot", None)
            .unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 2);
        assert_eq!(rows[0]["title"], expected);
        assert!(rows[0]["relevance"].as_f64().unwrap() > rows[1]["relevance"].as_f64().unwrap());
    }
}
