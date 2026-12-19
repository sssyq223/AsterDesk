use super::*;
use crate::session_collaboration as collaboration;
const PLUGIN: &str = "pi.session-orchestrator";
fn end(db: &Database, turn: &str) {
    sessions::end_turn_settling(db, turn, "completed", None, None, false, false).unwrap();
    collaboration::settle_turn(db, turn).unwrap();
}
fn claim(db: &Database, m: &collaboration::Message) -> String {
    collaboration::begin_turn(db, &m.target_session_id, &m.id, None, None).unwrap()
}
fn operation(db: &Database, method: &str, session: &str, turn: &str, id: &str) -> Value {
    handle(
        db,
        method,
        &json!({"pluginId":PLUGIN,"sourceSessionId":session,"sourceTurnId":turn,"executionId":id}),
    )
    .unwrap()
}
fn snapshot(db: &Database, team: &str) -> Run {
    read(db, team).unwrap().pop().unwrap()
}
fn handoff(db: &Database, run: &Run, from: &str, to: &str, turn: &str) -> Value {
    let a = run.executions.iter().find(|e| e.task_id == from).unwrap();
    let b = run.executions.iter().find(|e| e.task_id == to).unwrap();
    handle(db,"team.execution.handoff",&json!({"pluginId":PLUGIN,"sourceSessionId":a.session_id,"sourceTurnId":turn,"sourceExecutionId":a.id,"targetExecutionId":b.id,"text":"Read the exact upstream execution artifacts"})).unwrap()
}
fn fixture() -> (tempfile::TempDir, Database, String, String, Run) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let team = crate::team_conversations::create(
        &db,
        CreateInput {
            project_path: Some(project.to_string_lossy().into_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let turn = sessions::begin_turn(&db, &team.id, None, None).unwrap();
    let mut members = Vec::new();
    for name in ["Producer", "Analyst", "Reviewer"] {
        let member = create_member(
            &db,
            PLUGIN,
            MemberCreateInput {
                source_session_id: team.id.clone(),
                source_turn_id: turn.clone(),
                name: name.into(),
                role: name.into(),
                instructions: "Wait for the task plan".into(),
                idempotency_key: name.into(),
                ..Default::default()
            },
        )
        .unwrap();
        end(&db, &claim(&db, &member.dispatch));
        members.push(member.member.id);
    }
    end(&db, &turn);
    let pending = collaboration::pending_callbacks(&db, Some(&team.id)).unwrap();
    end(&db, &claim(&db, &pending[0]));
    let turn = sessions::begin_turn(&db, &team.id, None, None).unwrap();
    let tasks = [
        ("P", 0, vec![]),
        ("A", 1, vec!["P"]),
        ("B", 2, vec!["P"]),
        ("C", 3, vec!["P"]),
        ("J", 0, vec!["A", "B", "C"]),
        ("D", 1, vec!["J"]),
        ("E", 2, vec!["J"]),
        ("F", 3, vec!["J"]),
        ("Z", 0, vec!["D", "E", "F"]),
    ];
    let ids = std::iter::once(team.members[0].id.clone())
        .chain(members)
        .collect::<Vec<_>>();
    let plan = plan::Plan {
        goal: "Three parallel tasks, join, fork again, final join".into(),
        acceptance: "Independent task metrics and exact handoffs".into(),
        leader_id: ids[0].clone(),
        tasks: tasks
            .into_iter()
            .map(|(id, owner, deps)| plan::Task {
                id: id.into(),
                assignee_id: ids[owner].clone(),
                brief: format!("Run {id} once"),
                depends_on: deps.into_iter().map(str::to_owned).collect(),
                state: plan::TaskState::Pending,
            })
            .collect(),
    };
    let published =
        plan::publish_tracked(&db, PLUGIN, &team.id, &turn, 0, "tracked-plan", plan, true).unwrap();
    assert!(published["dispatches"].as_array().unwrap().is_empty());
    let run = snapshot(&db, &team.id);
    (dir, db, team.id, turn, run)
}
fn exec<'a>(run: &'a Run, task: &str) -> &'a Execution {
    run.executions.iter().find(|e| e.task_id == task).unwrap()
}
fn start(db: &Database, run: &Run, task: &str, turn: &str) {
    let e = exec(run, task);
    operation(db, "team.execution.begin", &e.session_id, turn, &e.id);
}
fn finish(db: &Database, run: &Run, task: &str, turn: &str) {
    let e = exec(run, task);
    operation(db, "team.execution.finish", &e.session_id, turn, &e.id);
}
fn step(db: &Database, session: &str, turn: &str, name: &str) {
    let row=serde_json::from_value(json!({"id":Uuid::new_v4().to_string(),"role":"tool","content":"Exact task work","toolName":name,"toolCallId":Uuid::new_v4().to_string(),"createdAt":crate::db::ms_to_ts(crate::db::now_ms())})).unwrap();
    sessions::append_message(db, session, &row, Some(turn)).unwrap();
}
#[test]
fn three_parallel_fork_join_fork_preserves_exact_execution_metrics_and_history() {
    let (dir, db, team, leader_turn, run) = fixture();
    start(&db, &run, "P", &leader_turn);
    finish(&db, &run, "P", &leader_turn);
    let mut first = Vec::new();
    for task in ["A", "B", "C"] {
        let result = handoff(&db, &run, "P", task, &leader_turn);
        let message = collaboration::get(&db, result["dispatch"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        let turn = claim(&db, &message);
        start(&db, &run, task, &turn);
        first.push((task, turn));
    }
    end(&db, &leader_turn);
    assert_eq!(
        snapshot(&db, &team)
            .executions
            .iter()
            .filter(|e| e.status == "running")
            .count(),
        3
    );
    for (i, (task, turn)) in first.iter().enumerate() {
        for _ in 0..=i {
            step(&db, &exec(&run, task).session_id, turn, "Read");
        }
        finish(&db, &run, task, turn);
        handoff(&db, &run, task, "J", turn);
        end(&db, turn);
        if i < 2 {
            assert!(collaboration::pending_callbacks(&db, Some(&team))
                .unwrap()
                .is_empty());
        }
    }
    let ready = collaboration::pending_callbacks(&db, Some(&team)).unwrap();
    assert_eq!(ready.len(), 1);
    let join = claim(&db, &ready[0]);
    start(&db, &run, "J", &join);
    finish(&db, &run, "J", &join);
    let mut second = Vec::new();
    for task in ["D", "E", "F"] {
        let result = handoff(&db, &run, "J", task, &join);
        let message = collaboration::get(&db, result["dispatch"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        let turn = claim(&db, &message);
        start(&db, &run, task, &turn);
        second.push((task, turn));
    }
    end(&db, &join);
    let middle = snapshot(&db, &team);
    assert_eq!(exec(&middle, "A").status, "completed");
    assert_eq!(exec(&middle, "D").status, "running");
    assert_eq!(exec(&middle, "A").steps, 1);
    assert_eq!(exec(&middle, "B").steps, 2);
    assert_eq!(exec(&middle, "C").steps, 3);
    for (task, turn) in second {
        step(&db, &exec(&run, task).session_id, &turn, "Write");
        finish(&db, &run, task, &turn);
        handoff(&db, &run, task, "Z", &turn);
        end(&db, &turn);
    }
    let notices = collaboration::pending_callbacks(&db, Some(&team)).unwrap();
    assert_eq!(notices.len(), 1);
    let final_turn = claim(&db, &notices[0]);
    start(&db, &run, "Z", &final_turn);
    finish(&db, &run, "Z", &final_turn);
    end(&db, &final_turn);
    let final_run = snapshot(&db, &team);
    assert!(final_run.executions.iter().all(|e| e.status == "completed"));
    assert_eq!(final_run.handoffs.len(), 12);
    assert_eq!(exec(&final_run, "D").steps, 1);
    assert_eq!(exec(&final_run, "A").steps, 1);
    assert!(collaboration::pending_callbacks(&db, None)
        .unwrap()
        .is_empty());
    let encoded = serde_json::to_value(&final_run).unwrap();
    drop(db);
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    collaboration::recover(&db).unwrap();
    assert_eq!(serde_json::to_value(snapshot(&db, &team)).unwrap(), encoded);
}
#[test]
fn ownership_dependency_and_replay_checks_are_not_based_on_member_prose() {
    let (_dir, db, team, turn, run) = fixture();
    let a = exec(&run, "A");
    let p = exec(&run, "P");
    assert!(handle(
        &db,
        "team.execution.begin",
        &json!({"pluginId":PLUGIN,"sourceSessionId":team,"sourceTurnId":turn,"executionId":a.id})
    )
    .unwrap_err()
    .to_string()
    .contains("another member"));
    start(&db, &run, "P", &turn);
    let before = snapshot(&db, &team);
    let replay = operation(&db, "team.execution.begin", &team, &turn, &p.id);
    assert_eq!(replay["replayed"], true);
    assert_eq!(
        exec(&before, "P").started_at,
        exec(&snapshot(&db, &team), "P").started_at
    );
    finish(&db, &run, "P", &turn);
    let result = handoff(&db, &run, "P", "A", &turn);
    let again = handoff(&db, &run, "P", "A", &turn);
    assert_eq!(result["handoff"]["id"], again["handoff"]["id"]);
    assert_eq!(snapshot(&db, &team).handoffs.len(), 1);
    assert!(handle(&db,"team.execution.finish",&json!({"pluginId":PLUGIN,"sourceSessionId":team,"sourceTurnId":turn,"executionId":p.id,"artifacts":["../private"]})).is_err());
}
#[test]
fn unfinished_execution_is_interrupted_on_restart_without_erasing_completed_work() {
    let (_dir, db, team, turn, run) = fixture();
    start(&db, &run, "P", &turn);
    finish(&db, &run, "P", &turn);
    let receipt = handoff(&db, &run, "P", "A", &turn);
    let message = collaboration::get(&db, receipt["dispatch"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let worker_turn = claim(&db, &message);
    start(&db, &run, "A", &worker_turn);
    recover(&db).unwrap();
    let recovered = snapshot(&db, &team);
    assert_eq!(exec(&recovered, "P").status, "completed");
    assert_eq!(exec(&recovered, "A").status, "interrupted");
    assert_eq!(exec(&recovered, "J").status, "blocked");
    assert_eq!(recovered.id, run.id);
}

#[test]
fn queued_handoff_recovers_and_failure_blocks_only_its_dependents() {
    let (_dir, db, team, turn, run) = fixture();
    start(&db, &run, "P", &turn);
    finish(&db, &run, "P", &turn);
    let receipt = handoff(&db, &run, "P", "A", &turn);
    end(&db, &turn);
    collaboration::recover(&db).unwrap();
    let pending = collaboration::pending_callbacks(&db, None).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, receipt["dispatch"]["id"]);
    let worker = claim(&db, &pending[0]);
    let a = exec(&run, "A");
    handle(&db, "team.execution.finish", &json!({"pluginId":PLUGIN,"sourceSessionId":a.session_id,"sourceTurnId":worker,"executionId":a.id,"outcome":"failed"})).unwrap();
    let result = snapshot(&db, &team);
    assert_eq!(exec(&result, "A").status, "failed");
    assert_eq!(exec(&result, "J").status, "blocked");
    assert_eq!(exec(&result, "Z").status, "blocked");
    assert_eq!(exec(&result, "B").status, "pending");
}

#[test]
fn replacement_preserves_old_runs_and_refuses_to_replace_running_work() {
    let (_dir, db, team, turn, run) = fixture();
    let revision = plan::history(&db, &team).unwrap().pop().unwrap();
    start(&db, &run, "P", &turn);
    assert!(plan::publish_tracked(
        &db,
        PLUGIN,
        &team,
        &turn,
        1,
        "replace",
        revision.plan.clone(),
        true
    )
    .is_err());
    finish(&db, &run, "P", &turn);
    handoff(&db, &run, "P", "A", &turn);
    plan::publish_tracked(&db, PLUGIN, &team, &turn, 1, "replace", revision.plan, true).unwrap();
    let runs = read(&db, &team).unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(exec(&runs[0], "P").status, "completed");
    assert_eq!(exec(&runs[0], "A").status, "cancelled");
    assert_eq!(runs[0].handoffs.len(), 1);
    assert_ne!(exec(&runs[0], "A").id, exec(&runs[1], "A").id);
    assert!(collaboration::pending_callbacks(&db, None)
        .unwrap()
        .is_empty());
    assert_eq!(plan::history(&db, &team).unwrap().len(), 2);
}

#[test]
fn same_session_handoff_continues_locally_with_independent_step_ranges() {
    let (_dir, db, team, turn, _) = fixture();
    let mut revision = plan::history(&db, &team).unwrap().pop().unwrap();
    revision.plan.tasks.retain(|t| t.id == "P" || t.id == "J");
    revision.plan.tasks[1].depends_on = vec!["P".into()];
    plan::publish_tracked(&db, PLUGIN, &team, &turn, 1, "local", revision.plan, true).unwrap();
    let run = snapshot(&db, &team);
    start(&db, &run, "P", &turn);
    step(&db, &team, &turn, "Read");
    finish(&db, &run, "P", &turn);
    let hop = handoff(&db, &run, "P", "J", &turn);
    assert!(hop["dispatch"].is_null());
    assert_eq!(hop["ready"], true);
    start(&db, &run, "J", &turn);
    step(&db, &team, &turn, "Read");
    step(&db, &team, &turn, "Read");
    finish(&db, &run, "J", &turn);
    end(&db, &turn);
    let run = snapshot(&db, &team);
    assert_eq!(exec(&run, "P").steps, 1);
    assert_eq!(exec(&run, "J").steps, 2);
    assert_eq!(run.handoffs[0].status, "completed");
    assert!(collaboration::pending_callbacks(&db, None)
        .unwrap()
        .is_empty());
}

#[test]
fn opting_out_retires_old_pending_executions_without_erasing_history() {
    let (_dir, db, team, turn, run) = fixture();
    let plan = plan::history(&db, &team).unwrap().pop().unwrap().plan;
    start(&db, &run, "P", &turn);
    assert!(
        plan::publish_tracked(&db, PLUGIN, &team, &turn, 1, "legacy", plan.clone(), false).is_err()
    );
    finish(&db, &run, "P", &turn);
    let old = handoff(&db, &run, "P", "A", &turn);
    plan::publish_tracked(&db, PLUGIN, &team, &turn, 1, "legacy", plan, false).unwrap();
    let runs = read(&db, &team).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(exec(&runs[0], "P").status, "completed");
    assert_eq!(exec(&runs[0], "A").status, "cancelled");
    assert_eq!(
        collaboration::get(&db, old["dispatch"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap()
            .status,
        "cancelled"
    );
    let history = plan::history(&db, &team).unwrap();
    assert_eq!(history.len(), 2);
    assert!(history[1].execution_run_id.is_none());
}

#[test]
fn artifact_references_allow_only_own_or_registered_completed_direct_dependencies() {
    let (_dir, db, team, turn, run) = fixture();
    let p = exec(&run, "P");
    let a = exec(&run, "A");
    let published = format!("{}/value.json", p.artifact_directory.as_deref().unwrap());
    start(&db, &run, "P", &turn);
    handle(&db,"team.execution.finish",&json!({"pluginId":PLUGIN,"sourceSessionId":team,"sourceTurnId":turn,"executionId":p.id,"artifacts":[published]})).unwrap();
    let receipt = handoff(&db, &run, "P", "A", &turn);
    let message = collaboration::get(&db, receipt["dispatch"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let worker = claim(&db, &message);
    for invalid in [
        format!(
            "{}/unregistered.json",
            p.artifact_directory.as_deref().unwrap()
        ),
        format!(
            "{}/value.json",
            exec(&run, "B").artifact_directory.as_deref().unwrap()
        ),
        "../private".into(),
    ] {
        assert!(handle(&db,"team.execution.finish",&json!({"pluginId":PLUGIN,"sourceSessionId":a.session_id,"sourceTurnId":worker,"executionId":a.id,"artifacts":[invalid]})).is_err());
    }
    handle(&db,"team.execution.finish",&json!({"pluginId":PLUGIN,"sourceSessionId":a.session_id,"sourceTurnId":worker,"executionId":a.id,"artifacts":[published]})).unwrap();
    assert_eq!(exec(&snapshot(&db, &team), "A").artifacts, vec![published]);
    let own = exec(&run, "B");
    let receipt = handoff(&db, &run, "P", "B", &turn);
    let message = collaboration::get(&db, receipt["dispatch"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let other = claim(&db, &message);
    handle(&db,"team.execution.finish",&json!({"pluginId":PLUGIN,"sourceSessionId":own.session_id,"sourceTurnId":other,"executionId":own.id,"artifacts":["nested/value.json"]})).unwrap();
    assert_eq!(
        exec(&snapshot(&db, &team), "B").artifacts,
        vec![format!(
            "{}/nested/value.json",
            own.artifact_directory.as_deref().unwrap()
        )]
    );
}
