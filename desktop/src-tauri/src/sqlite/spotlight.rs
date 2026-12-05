use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime};

use super::connection::{with_open, with_open_mut};

/// 7-day half-life for Spotlight frecency decay.
pub const SPOTLIGHT_HALF_LIFE_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1_000.0;

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS spotlight_usage (
  item_key TEXT PRIMARY KEY,
  item_kind TEXT NOT NULL,
  launch_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL,
  frecency REAL NOT NULL DEFAULT 0.0,
  query_affinities_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_spotlight_usage_frecency
  ON spotlight_usage(frecency DESC, last_used_at DESC);

CREATE TABLE IF NOT EXISTS spotlight_favorites (
  item_key TEXT PRIMARY KEY,
  item_kind TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spotlight_favorites_order
  ON spotlight_favorites(sort_order ASC, created_at ASC);
";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightUsageRow {
    pub item_key: String,
    pub item_kind: String,
    pub launch_count: i64,
    pub last_used_at: i64,
    pub frecency: f64,
    pub query_affinities: HashMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightFavoriteRow {
    pub item_key: String,
    pub item_kind: String,
    pub sort_order: i64,
    pub created_at: i64,
}

fn load_usage_from(conn: &Connection) -> Result<Vec<SpotlightUsageRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT item_key, item_kind, launch_count, last_used_at, frecency, query_affinities_json
             FROM spotlight_usage
             ORDER BY frecency DESC, last_used_at DESC
             LIMIT 500",
        )
        .map_err(|e| format!("prepare spotlight usage query: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            let raw_affinities: String = row.get(5)?;
            let query_affinities =
                serde_json::from_str::<HashMap<String, i64>>(&raw_affinities).unwrap_or_default();
            Ok(SpotlightUsageRow {
                item_key: row.get(0)?,
                item_kind: row.get(1)?,
                launch_count: row.get(2)?,
                last_used_at: row.get(3)?,
                frecency: row.get(4)?,
                query_affinities,
            })
        })
        .map_err(|e| format!("read spotlight usage rows: {e}"))?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| format!("collect spotlight usage rows: {e}"))
}

fn record_usage_in(
    conn: &Connection,
    item_key: &str,
    item_kind: &str,
    query: Option<&str>,
    now: i64,
) -> Result<SpotlightUsageRow, String> {
    let existing: Option<(i64, i64, f64, String)> = conn
        .query_row(
            "SELECT launch_count, last_used_at, frecency, query_affinities_json
             FROM spotlight_usage
             WHERE item_key = ?1",
            params![item_key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("read existing spotlight usage: {e}"))?;

    let (launch_count, frecency, mut affinities) = match existing {
        Some((count, prev_at, prev_frecency, raw_aff)) => {
            let elapsed = (now - prev_at).max(0) as f64;
            let decayed = prev_frecency * 0.5_f64.powf(elapsed / SPOTLIGHT_HALF_LIFE_MS);
            let aff = serde_json::from_str::<HashMap<String, i64>>(&raw_aff).unwrap_or_default();
            (count + 1, decayed + 1.0, aff)
        }
        None => (1, 1.0, HashMap::new()),
    };

    if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
        let normalized = q.to_lowercase();
        let entry = affinities.entry(normalized).or_insert(0);
        *entry = (*entry + 1).min(50);
        if affinities.len() > 24 {
            let mut pairs: Vec<(String, i64)> = affinities.into_iter().collect();
            pairs.sort_by_key(|a| std::cmp::Reverse(a.1));
            pairs.truncate(24);
            affinities = pairs.into_iter().collect();
        }
    }

    let raw_aff = serde_json::to_string(&affinities).unwrap_or_else(|_| "{}".to_string());
    conn.execute(
        "INSERT INTO spotlight_usage (item_key, item_kind, launch_count, last_used_at, frecency, query_affinities_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(item_key) DO UPDATE SET
           item_kind = excluded.item_kind,
           launch_count = excluded.launch_count,
           last_used_at = excluded.last_used_at,
           frecency = excluded.frecency,
           query_affinities_json = excluded.query_affinities_json",
        params![item_key, item_kind, launch_count, now, frecency, raw_aff],
    )
    .map_err(|e| format!("upsert spotlight usage: {e}"))?;

    Ok(SpotlightUsageRow {
        item_key: item_key.to_string(),
        item_kind: item_kind.to_string(),
        launch_count,
        last_used_at: now,
        frecency,
        query_affinities: affinities,
    })
}

fn load_favorites_from(conn: &Connection) -> Result<Vec<SpotlightFavoriteRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT item_key, item_kind, sort_order, created_at
             FROM spotlight_favorites
             ORDER BY sort_order ASC, created_at ASC",
        )
        .map_err(|e| format!("prepare spotlight favorites query: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SpotlightFavoriteRow {
                item_key: row.get(0)?,
                item_kind: row.get(1)?,
                sort_order: row.get(2)?,
                created_at: row.get(3)?,
            })
        })
        .map_err(|e| format!("read spotlight favorites: {e}"))?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| format!("collect spotlight favorites: {e}"))
}

fn toggle_favorite_in(
    conn: &Connection,
    item_key: &str,
    item_kind: &str,
    now: i64,
) -> Result<bool, String> {
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM spotlight_favorites WHERE item_key = ?1",
            params![item_key],
            |_| Ok(true),
        )
        .optional()
        .map_err(|e| format!("check spotlight favorite: {e}"))?
        .unwrap_or(false);

    if exists {
        conn.execute(
            "DELETE FROM spotlight_favorites WHERE item_key = ?1",
            params![item_key],
        )
        .map_err(|e| format!("remove spotlight favorite: {e}"))?;
        return Ok(false);
    }

    let next_order: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM spotlight_favorites",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format!("read max spotlight favorite order: {e}"))?;

    conn.execute(
        "INSERT INTO spotlight_favorites (item_key, item_kind, sort_order, created_at)
         VALUES (?1, ?2, ?3, ?4)",
        params![item_key, item_kind, next_order, now],
    )
    .map_err(|e| format!("insert spotlight favorite: {e}"))?;
    Ok(true)
}

pub fn load_spotlight_usage<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<SpotlightUsageRow>, String> {
    with_open(app, load_usage_from)?
}

pub fn record_spotlight_usage<R: Runtime>(
    app: &AppHandle<R>,
    item_key: &str,
    item_kind: &str,
    query: Option<&str>,
) -> Result<SpotlightUsageRow, String> {
    let now = chrono::Utc::now().timestamp_millis();
    with_open_mut(app, |conn| record_usage_in(conn, item_key, item_kind, query, now))?
}

pub fn load_spotlight_favorites<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Vec<SpotlightFavoriteRow>, String> {
    with_open(app, load_favorites_from)?
}

pub fn toggle_spotlight_favorite<R: Runtime>(
    app: &AppHandle<R>,
    item_key: &str,
    item_kind: &str,
) -> Result<bool, String> {
    let now = chrono::Utc::now().timestamp_millis();
    with_open_mut(app, |conn| toggle_favorite_in(conn, item_key, item_kind, now))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(DDL).unwrap();
        conn
    }

    #[test]
    fn spotlight_usage_tracks_decayed_frecency_and_query_affinities() {
        let conn = mem_conn();
        let t0 = 1_750_000_000_000_i64;
        let first = record_usage_in(&conn, "app:/Applications/Slack.app", "app", Some("sl"), t0).unwrap();
        assert_eq!(first.launch_count, 1);
        assert!((first.frecency - 1.0).abs() < 1e-6);
        assert_eq!(first.query_affinities.get("sl"), Some(&1));

        // 7 days later: previous frecency halves from 1.0 to 0.5, then +1.0 = 1.5
        let t1 = t0 + SPOTLIGHT_HALF_LIFE_MS as i64;
        let second = record_usage_in(&conn, "app:/Applications/Slack.app", "app", Some("SL"), t1).unwrap();
        assert_eq!(second.launch_count, 2);
        assert!((second.frecency - 1.5).abs() < 1e-3);
        assert_eq!(second.query_affinities.get("sl"), Some(&2));
    }

    #[test]
    fn spotlight_favorites_toggles_and_preserves_order() {
        let conn = mem_conn();
        assert!(toggle_favorite_in(&conn, "app:/Applications/Brave Browser.app", "app", 100).unwrap());
        assert!(toggle_favorite_in(&conn, "app:/Applications/Google Chrome.app", "app", 200).unwrap());
        let favs = load_favorites_from(&conn).unwrap();
        assert_eq!(favs.len(), 2);
        assert_eq!(favs[0].item_key, "app:/Applications/Brave Browser.app");
        assert_eq!(favs[1].item_key, "app:/Applications/Google Chrome.app");

        assert!(!toggle_favorite_in(&conn, "app:/Applications/Brave Browser.app", "app", 300).unwrap());
        let favs = load_favorites_from(&conn).unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].item_key, "app:/Applications/Google Chrome.app");
    }
}
