//! Progress for the cloud computer proposed by this paired Mac. Only menu
//! clicks send controls. Polling never launches a window or resumes a job.
use serde::Deserialize;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    AppHandle,
};
use tokio::sync::mpsc;
use uuid::Uuid;

static VIEW: Mutex<Option<Progress>> = Mutex::new(None);
static QUEUE: OnceLock<mpsc::Sender<(u64, Event)>> = OnceLock::new();
static GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
struct Progress {
    job: Uuid,
    kind: String,
    state: String,
    phase: Option<String>,
    completed: Option<u32>,
    total: Option<u32>,
    rows: Option<u32>,
    failed: Option<u32>,
    #[serde(default)]
    saved: bool,
    #[serde(skip)]
    offline: bool,
}

impl Progress {
    fn activity(&self) -> &'static str {
        match self.kind.as_str() {
            "pallet" => "Pallet prospects",
            "food" => "Food prospects",
            "materials" => "Materials prospects",
            "agriculture" => "Agriculture prospects",
            "pages" => "Page research",
            "writer" => "Writer",
            "impress" => "Impress",
            "calc" => "Calc",
            _ => "Cloud computer",
        }
    }

    fn counts(&self) -> Option<(u32, u32)> {
        self.completed
            .zip(self.total)
            .filter(|(done, total)| *total > 0 && done <= total)
    }

    fn label(&self) -> &'static str {
        if self.offline {
            return "Reconnecting";
        }
        match (self.state.as_str(), self.phase.as_deref()) {
            ("review", _) => "Review",
            ("starting", _) => "Starting",
            ("researching", _) => "Researching",
            ("paused", _) | ("ready", Some("paused")) => "Paused",
            ("ready", Some("running")) => "Editing",
            (_, Some("interrupted")) => "Interrupted",
            ("ready", Some("stopped")) => "Edits stopped",
            ("ready", _) if self.saved => "Saved",
            ("ready", _) => "Ready",
            ("sleeping", _) => "Sleeping",
            ("failed", _) => "Failed",
            _ => "Check status",
        }
    }

    fn badge(&self) -> String {
        match self.label() {
            "Researching" | "Editing" => {
                if let Some((n, total)) = self.counts().filter(|(_, t)| *t > 1) {
                    return format!("{n}/{total}");
                }
            }
            "Saved" if self.rows.is_some() => {
                let n = self.rows.unwrap_or_default();
                return format!("{n} {}", if n == 1 { "row" } else { "rows" });
            }
            "Reconnecting" => return "Offline".into(),
            "Edits stopped" => return "Stopped".into(),
            _ => (),
        }
        self.label().into()
    }

    fn summary(&self) -> String {
        let mut text = format!("{} · {}", self.activity(), self.label());
        if self.state == "review" || self.offline {
            return text;
        }
        if let Some((done, total)) = self.counts() {
            let unit = if self.phase.is_some() {
                "edits"
            } else if self.kind == "pages" {
                "pages"
            } else {
                "sources"
            };
            if total > 1 || self.phase.is_some() {
                text.push_str(&format!(" · {done}/{total} {unit}"));
            }
        }
        if let Some(rows) = self.rows {
            let unit = match (self.kind.as_str(), rows) {
                ("pages", 1) => "row",
                ("pages", _) => "rows",
                (_, 1) => "company",
                _ => "companies",
            };
            text.push_str(&format!(" · {rows} {unit}"));
        }
        if let Some(failed) = self.failed.filter(|n| *n > 0) {
            text.push_str(&format!(" · {failed} failed"));
        }
        text
    }

    fn controls(&self) -> Vec<(&'static str, &'static str)> {
        if self.offline {
            return vec![];
        }
        let mut items = vec![];
        match (self.state.as_str(), self.phase.as_deref()) {
            ("researching" | "paused", _) if self.kind == "pages" => {
                if self.state == "researching" {
                    items.push(("pauseResearch", "Pause research"));
                } else {
                    items.push(("resumeResearch", "Resume research"));
                }
                if self.counts().is_some_and(|(n, total)| n > 0 && n < total) {
                    items.push(("finishResearch", "Finish with collected rows"));
                }
            }
            ("ready", Some("running" | "paused")) => {
                if self.phase.as_deref() == Some("running") {
                    items.push(("pauseEdits", "Pause edits"));
                } else {
                    items.push(("resumeEdits", "Resume edits"));
                }
                items.push(("stopEdits", "Stop remaining edits"));
            }
            _ => (),
        }
        items
    }

    fn interval(&self) -> Duration {
        Duration::from_secs(match self.label() {
            "Researching" | "Editing" | "Starting" => 6,
            "Review" | "Paused" => 15,
            "Reconnecting" => 45,
            _ => 90,
        })
    }
}

enum Event {
    Refresh,
    Control(Uuid, String),
}

fn current() -> Option<Progress> {
    VIEW.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(super) fn insert(app: &AppHandle, menu: &Menu<tauri::Wry>) -> tauri::Result<()> {
    let mut position = menu
        .items()?
        .iter()
        .position(|item| item.id().as_ref() == "show_control")
        .unwrap_or(0);
    let Some(job) = current() else {
        return menu.insert(
            &MenuItem::with_id(app, "cloud-open", "Cloud computer…", true, None::<&str>)?,
            position,
        );
    };
    menu.insert(&PredefinedMenuItem::separator(app)?, position)?;
    position += 1;
    let mut add = |action: &str, title: &str, enabled: bool| -> tauri::Result<()> {
        let id = format!("cloud-job:{}:{action}", job.job);
        menu.insert(
            &MenuItem::with_id(app, id, title, enabled, None::<&str>)?,
            position,
        )?;
        position += 1;
        Ok(())
    };
    add("summary", &job.summary(), false)?;
    add(
        "open",
        match job.state.as_str() {
            "review" => "Review cloud request…",
            "ready" => "Watch and control…",
            _ => "Open cloud computer…",
        },
        true,
    )?;
    for (action, title) in job.controls() {
        add(action, title, true)?;
    }
    add("refresh", "Refresh cloud progress", true)?;
    add("hide", "Hide cloud progress", true)?;
    menu.insert(&PredefinedMenuItem::separator(app)?, position)
}

fn publish(app: &AppHandle, next: Option<Progress>, generation: u64) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let badge = next.as_ref().map(Progress::badge).unwrap_or_default();
        {
            let mut state = VIEW.lock().unwrap_or_else(|e| e.into_inner());
            if *state == next {
                return;
            }
            *state = next;
        }
        if let Some(tray) = handle.tray_by_id(super::TRAY_ID) {
            let _ = tray.set_title(Some(badge));
            if let Ok(menu) = super::build_menu(&handle) {
                let _ = tray.set_menu(Some(menu));
            }
        }
    });
}

pub(crate) fn reset(app: &AppHandle) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    publish(app, None, generation);
}

pub(crate) fn refresh() {
    if let Some(sender) = QUEUE.get() {
        let _ = sender.try_send((GENERATION.load(Ordering::SeqCst), Event::Refresh));
    }
}

pub(super) fn clicked(app: &AppHandle, id: &str) {
    if id == "cloud-open" {
        refresh();
        let _ = crate::commands::open_web_app(app.clone(), Some("/browser".into()));
        return;
    }
    let Some((key, action)) = id
        .strip_prefix("cloud-job:")
        .and_then(|s| s.split_once(':'))
    else {
        return;
    };
    let Some(job) = current().filter(|p| p.job.to_string() == key) else {
        return;
    };
    match action {
        "open" => {
            let _ = crate::commands::open_web_app(
                app.clone(),
                Some(format!("/browser#computer-{}", job.job)),
            );
            refresh();
        }
        "refresh" => refresh(),
        "hide" => reset(app),
        _ if job.controls().iter().any(|(a, _)| *a == action) => {
            if let Some(sender) = QUEUE.get() {
                let _ = sender.try_send((
                    GENERATION.load(Ordering::SeqCst),
                    Event::Control(job.job, action.into()),
                ));
            }
        }
        _ => (),
    }
}

async fn fetch(app: &AppHandle, event: Event) -> Result<Option<Progress>, ()> {
    let Some(credential) = crate::settings::device_credential(app) else {
        return Ok(None);
    };
    let args = match event {
        Event::Refresh => json!({}),
        Event::Control(id, action) => json!({"id":id,"action":action}),
    };
    let reply = crate::sync::http_client()
        .map_err(|_| ())?
        .post(crate::base_url::join(
            &credential.base,
            "/api/assistant/computer",
        ))
        .timeout(Duration::from_secs(20))
        .bearer_auth(credential.token)
        .json(&json!({"name":"desktop_tray","args":args}))
        .send()
        .await
        .map_err(|_| ())?;
    match reply.status().as_u16() {
        200 => reply.json::<Progress>().await.map(Some).map_err(|_| ()),
        204 | 401 | 403 => Ok(None),
        _ => Err(()),
    }
}

pub(super) fn install(app: &AppHandle) {
    let (tx, mut rx) = mpsc::channel(8);
    if QUEUE.set(tx).is_err() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut delay = Some((GENERATION.load(Ordering::SeqCst), Duration::ZERO));
        let mut misses = 0;
        loop {
            let (generation, event) = if let Some((scheduled, interval)) = delay {
                match tokio::time::timeout(interval, rx.recv()).await {
                    Ok(Some(event)) => event,
                    Ok(None) => break,
                    Err(_) => (scheduled, Event::Refresh),
                }
            } else if let Some(event) = rx.recv().await {
                event
            } else {
                break;
            };
            if GENERATION.load(Ordering::SeqCst) != generation {
                delay = None;
                continue;
            }
            let control = matches!(event, Event::Control(..));
            let mut result = fetch(&app, event).await;
            // A late click may have missed its step. Read state once, never
            // retry an uncertain write or apply it to a replacement job.
            if control && result.is_err() {
                result = fetch(&app, Event::Refresh).await;
            }
            if GENERATION.load(Ordering::SeqCst) != generation {
                delay = None;
                continue;
            }
            if result.is_err() {
                misses += 1;
            } else {
                misses = 0;
            }
            let next = result.unwrap_or_else(|_| {
                current().map(|mut p| {
                    p.offline = true;
                    p
                })
            });
            delay = match next.as_ref() {
                Some(p) => Some((generation, p.interval())),
                None if (1..=3).contains(&misses) => Some((generation, Duration::from_secs(45))),
                None => None,
            };
            publish(&app, next, generation);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(state: &str) -> Progress {
        serde_json::from_value(json!({"job":Uuid::new_v4(),"state":state,"kind":"pages","completed":3,"total":8,"rows":2,"failed":1})).unwrap()
    }
    #[test]
    fn never_offers_approval_or_discard_and_counts_partial_results() {
        let mut p = fixture("review");
        assert!(p.controls().is_empty());
        assert_eq!(p.badge(), "Review");
        p.state = "researching".into();
        assert_eq!(p.badge(), "3/8");
        assert_eq!(p.controls()[0].0, "pauseResearch");
        assert!(p.summary().contains("1 failed"));
        p.state = "paused".into();
        assert_eq!(p.controls()[0].0, "resumeResearch");
        assert_eq!(p.controls()[1].0, "finishResearch");
        p.state = "ready".into();
        p.saved = true;
        assert!(p.controls().is_empty());
        assert!(p.summary().contains("3/8 pages"));
        assert_eq!(p.badge(), "2 rows");
    }
    #[test]
    fn interrupted_edits_and_offline_jobs_have_no_controls() {
        let mut p = fixture("ready");
        p.kind = "writer".into();
        p.rows = None;
        p.phase = Some("running".into());
        assert_eq!(p.controls()[0].0, "pauseEdits");
        p.phase = Some("paused".into());
        assert_eq!(p.controls()[0].0, "resumeEdits");
        assert_eq!(p.controls()[1].0, "stopEdits");
        p.offline = true;
        assert_eq!(p.badge(), "Offline");
        assert!(p.controls().is_empty());
        p.offline = false;
        p.phase = Some("interrupted".into());
        assert!(p.controls().is_empty());
        assert_eq!(p.label(), "Interrupted");
    }
}
