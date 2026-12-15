//! Device-only preferences. Never send window titles, edit counts or app
//! names to the polish endpoint. Only the resulting writing style is sent.
use crate::{settings, vocabulary::Correction};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::AppHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Style { Natural, Friendly, Professional, Verbatim, Concise, Technical }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub from: String,
    pub to: String,
    pub count: u16,
    pub approved: bool,
}

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Preferences {
    pub voice: crate::voice_mode::VoiceMode,
    pub apps: BTreeMap<String, Style>,
    pub learn: bool,
    pub automatic: bool,
    pub spoken: bool,
    pub terms: Vec<Entry>,
    pub shorter: u16,
    pub longer: u16,
}

impl Preferences {
    fn style(&self, app: &str, title: &str) -> Option<Style> {
        let matched = |name: &str| self.apps.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| *v);
        if title.split(['|', '–', '—', '-']).any(|part| part.trim().eq_ignore_ascii_case("gmail")) {
            if let Some(gmail) = matched("Gmail") { return Some(gmail); }
        }
        if let Some(style) = matched(app) { return Some(style); }
        if !self.learn || !self.automatic { return None; }
        if self.shorter >= 3 && self.shorter > self.longer.saturating_mul(2) { return Some(Style::Concise); }
        if self.longer >= 3 && self.longer > self.shorter.saturating_mul(2) { return Some(Style::Natural); }
        None
    }

    pub fn current_style(&self) -> Option<Style> {
        if self.apps.is_empty() && !self.automatic { return None; }
        let (pid, app) = crate::app_menu::frontmost()?;
        let app = app?;
        let title = if self.apps.keys().any(|name| name.eq_ignore_ascii_case("gmail"))
            && ["Safari", "Google Chrome", "Firefox", "Arc", "Brave Browser", "Microsoft Edge"].contains(&app.as_str()) {
            crate::front_window::read(pid, None).title.unwrap_or_default()
        } else { String::new() };
        self.style(&app, &title)
    }

    pub fn fixes(&self) -> Vec<Correction> {
        self.terms.iter().filter(|e| e.approved).map(|e| Correction { from: e.from.clone(), to: e.to.clone() }).collect()
    }

    fn observe(&mut self, before: &str, after: &str) {
        if !self.learn || before == after { return; }
        let a: Vec<_> = before.split_whitespace().collect();
        let b: Vec<_> = after.split_whitespace().collect();
        // Count intentional changes in length, excluding a cleared field,
        // a different message or the next sentence typed after the paste.
        if a.len().min(b.len()) >= 6 && a.len().abs_diff(b.len()) >= 3
            && a.len().abs_diff(b.len()) * 5 >= a.len()
            && !after.starts_with(before) && !before.starts_with(after)
            && a.iter().take(80).filter(|w| b.iter().take(80).any(|t| t.eq_ignore_ascii_case(w))).count() * 2 >= a.len().min(b.len()) {
            if a.len() > b.len() { self.shorter = self.shorter.saturating_add(1); }
            else { self.longer = self.longer.saturating_add(1); }
            return;
        }
        let left = a.iter().zip(&b).take_while(|(x,y)| x == y).count();
        let right = a[left..].iter().rev().zip(b[left..].iter().rev()).take_while(|(x,y)| x == y).count();
        let from = a[left..a.len()-right].join(" ");
        let to = b[left..b.len()-right].join(" ");
        let from = from.trim_matches(['.', ',', '!', '?', ';', ':']);
        let to = to.trim_matches(['.', ',', '!', '?', ';', ':']);
        if from == to || !term(from) || !term(to) { return; }
        if let Some(entry) = self.terms.iter_mut().find(|e| e.from.eq_ignore_ascii_case(from) && e.to == to) {
            entry.count = entry.count.saturating_add(1);
        } else if self.terms.len() < 100 {
            self.terms.push(Entry { from: from.into(), to: to.into(), count: 1, approved: false });
        }
    }
}

fn term(word: &str) -> bool {
    (3..=48).contains(&word.chars().count()) && word.split_whitespace().count() <= 3
        && word.chars().any(char::is_alphabetic)
        && word.chars().all(|c| c.is_alphabetic() || " .-'’+#".contains(c))
}

// Only the explicit settings form accepts code. Keep observation restricted
// to short ordinary phrases, even when Developer mode is active.
fn manual_spelling(from: &str, to: &str) -> bool {
    if term(from) && term(to) {
        return true;
    }
    // Speech often inserts a comma between parts of a name. Require it to
    // be typed in the alias so we never join unrelated words by guessing.
    let heard = from.replace(", ", " ");
    if !term(&heard) || from.chars().count() > 48 || !(3..=96).contains(&to.len()) {
        return false;
    }
    // New path aliases accept relative source files with named segments only.
    let segment = |s: &str| {
        s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    };
    if !to.contains(['/', '.']) {
        return segment(to) && to.bytes().any(|b| b.is_ascii_alphabetic());
    }
    let Some((stem, ext)) = to.rsplit_once('.') else { return false };
    matches!(ext, "ts" | "tsx" | "js" | "jsx" | "mjs" | "vue" | "svelte" | "html" | "css" |
        "swift" | "rs" | "py" | "go" | "java" | "kt" | "cpp" | "c" | "h" | "rb" | "php" |
        "json" | "toml" | "yaml" | "yml" | "md" | "sql")
        && stem.split('/').all(segment)
}

pub fn observe(app: &AppHandle, original: &str, corrected: &str) {
    if settings::load(app).writing.learn {
        if let Err(error) = settings::update(app, |s| s.writing.observe(original, corrected)) {
            tracing::warn!(%error, "could not update local writing preferences");
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Change {
    Voice { mode: crate::voice_mode::VoiceMode },
    App { name: String, style: Option<Style> },
    Learn { enabled: bool },
    Automatic { enabled: bool },
    Spoken { enabled: bool },
    Approve { from: String, to: String },
    Forget { from: String, to: String },
    ResetCounts,
}

#[tauri::command(async)]
pub fn change_writing(app: AppHandle, change: Change) -> Result<Preferences, String> {
    match &change {
        Change::App { name, .. } if name.trim().is_empty() || name.len() > 128 => return Err("Enter an app name.".into()),
        Change::Approve { from, to } if !manual_spelling(from, to) => return Err("Enter a short spoken phrase and a name, identifier or relative source filename.".into()),
        _ => {}
    }
    let updated = settings::update(&app, |s| {
        let prefs = &mut s.writing;
        match change {
            Change::Voice { mode } => prefs.voice = mode,
            Change::App { name, style } => {
                let key = name.trim();
                prefs.apps.retain(|n, _| !n.eq_ignore_ascii_case(key));
                if let Some(style) = style { prefs.apps.insert(key.to_owned(), style); }
            }
            Change::Learn { enabled } => prefs.learn = enabled,
            Change::Automatic { enabled } => prefs.automatic = enabled,
            Change::Spoken { enabled } => prefs.spoken = enabled,
            Change::Approve { from, to } => {
                prefs.terms.retain(|e| !e.from.eq_ignore_ascii_case(&from));
                prefs.terms.insert(0, Entry { from, to, count: 0, approved: true });
            }
            Change::Forget { from, to } => prefs.terms.retain(|e| e.from != from || e.to != to),
            Change::ResetCounts => {
                prefs.shorter = 0;
                prefs.longer = 0;
                prefs.terms.retain(|e| e.approved);
            }
        }
    })?;
    Ok(updated.writing)
}

// Resolve explicit weekday corrections without dropping surrounding words
// or guessing which unrelated name or number a speaker intended.
pub fn spoken(text: &str) -> String {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        let day = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
        regex::Regex::new(&format!(r"(?i)\b{day}\b[\s,.—-]+actually[, ]+change that to ({day})\b")).unwrap()
    });
    RE.replace_all(text, "$1").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_code_spellings_stay_out_of_automatic_learning() {
        let mut prefs = Preferences { learn: true, ..Default::default() };
        for (from, to) in [
            ("API key", "API_KEY"), ("handle, save", "handleSave"),
            ("UI settings, TSX", "ui/Settings.tsx"), ("version two", "version2_id"),
        ] {
            assert!(manual_spelling(from, to));
            prefs.observe(from, to);
        }
        assert!(prefs.terms.is_empty());
        for bad in ["1234", "../lib.rs", "/tmp/main.py", "src/.env", "abc//main.js",
                    "https://example.com", "a@b.org", "foo/bar.com", r"a\b.ts", "a\nb.ts"] {
            assert!(!manual_spelling("test alias", bad), "{bad}");
        }
        assert!(manual_spelling("dot env", ".env")); // Existing plain spellings still work.
        assert!(!manual_spelling("a@b.org", "API_KEY"));
        assert!(!manual_spelling("version 1234", "API_KEY"));
    }

    #[test]
    fn optional_learning_never_auto_applies_spelling() {
        let mut p = Preferences::default();
        p.observe("Use re packify", "Use Repackify");
        assert!(p.terms.is_empty());
        p.learn = true;
        for _ in 0..2 { p.observe("Use re packify.", "Use Repackify."); }
        assert_eq!(p.terms[0].count, 2);
        assert!(p.fixes().is_empty());
        p.observe("Email a@b.org", "Email c@d.org");
        p.observe("Code 1234", "Code 5678");
        assert_eq!(p.terms.len(), 1);
    }

    #[test]
    fn app_rule_precedes_length_and_gmail_precedes_browser() {
        let mut p = Preferences { learn: true, automatic: true, ..Default::default() };
        for _ in 0..3 { p.observe("Please send the draft to our team by Friday morning", "Send the draft to our team Friday"); }
        assert_eq!(p.style("Notes", ""), Some(Style::Concise));
        p.apps.insert("Chrome".into(), Style::Natural);
        p.apps.insert("Gmail".into(), Style::Professional);
        assert_eq!(p.style("Chrome", "Work"), Some(Style::Natural));
        assert_eq!(p.style("Chrome", "Inbox - name - Gmail"), Some(Style::Professional));
        p.automatic = false;
        assert_eq!(p.style("Notes", ""), None);
    }

    #[test]
    fn explicit_day_fix_keeps_the_rest_of_the_sentence() {
        assert_eq!(spoken("Meet on Monday, actually, change that to Thursday at noon."), "Meet on Thursday at noon.");
        assert_eq!(spoken("Meet Sam. Actually, change that to Thursday."), "Meet Sam. Actually, change that to Thursday.");
    }
}
