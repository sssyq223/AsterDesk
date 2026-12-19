//! Read-only execution ledger for the team work panel. No model input or scheduling.
use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub id: String,
    pub round_id: String,
    pub source_member_id: String,
    pub target_member_id: String,
    pub status: String,
    pub created_at: String,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub steps: i64,
}

pub(super) fn read(db: &Database, team: &str) -> Result<Vec<Delivery>> {
    let mut query = db.conn().prepare(&format!(
        "WITH RECURSIVE {}, {}, round_roots(turn_id,root_id) AS (
           SELECT DISTINCT route.source_turn_id,route.source_turn_id FROM team_routes route
           WHERE NOT EXISTS (SELECT 1 FROM leader_wake_routes wake
             JOIN session_collaboration_messages notice ON notice.id=wake.id
             WHERE notice.turn_id=route.source_turn_id)
           UNION
           SELECT notice.turn_id,parent.root_id FROM round_roots parent
           JOIN leader_wake_routes wake ON wake.source_turn_id=parent.turn_id
           JOIN session_collaboration_messages notice ON notice.id=wake.id
           WHERE notice.turn_id IS NOT NULL
         ) SELECT m.id, COALESCE(root.root_id,route.source_turn_id), sender.id, target.id,
         m.status, m.created_at, t.started_at, t.ended_at,
         COALESCE(counts.steps,0)
         FROM team_routes route
         JOIN session_collaboration_messages m ON m.id=route.message_id
         LEFT JOIN round_roots root ON root.turn_id=route.source_turn_id
         JOIN team_members sender ON sender.team_session_id=?1 AND sender.session_id=m.source_session_id
         JOIN team_members target ON target.team_session_id=?1 AND target.session_id=m.target_session_id
         LEFT JOIN turns t ON t.id=m.turn_id
         LEFT JOIN (SELECT step.turn_id,COUNT(*) steps FROM messages step
           JOIN team_members owner ON owner.session_id=step.session_id
           WHERE owner.team_session_id=?1 AND step.role='tool' GROUP BY step.turn_id
         ) counts ON counts.turn_id=t.id
         ORDER BY m.created_at,m.rowid", wake::ROUTES_SQL, wake::WAKES_SQL))?;
    let rows = query.query_map([team], |r| {
        Ok(Delivery {
            id: r.get(0)?,
            round_id: r.get(1)?,
            source_member_id: r.get(2)?,
            target_member_id: r.get(3)?,
            status: r.get(4)?,
            created_at: crate::db::ms_to_ts(r.get(5)?),
            started_at: r.get::<_, Option<i64>>(6)?.map(crate::db::ms_to_ts),
            ended_at: r.get::<_, Option<i64>>(7)?.map(crate::db::ms_to_ts),
            steps: r.get(8)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}
