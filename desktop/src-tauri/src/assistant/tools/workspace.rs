//! Conversational workspace calls share Do's review queue with MCP.
//! Only proposals returned to this conversation can be queried or stopped.
use super::{Action, Facts, Ran, Requester, Row, Tier};
use serde_json::{json, Value};
use tauri::AppHandle;
use uuid::Uuid;

mod cloud;

pub(super) const NAMES: [&str; 10] = [
    "cloud_computer_propose",
    "cloud_research_propose",
    "cloud_computer_status",
    "cloud_computer_withdraw",
    "browser_propose",
    "browser_status",
    "browser_stop",
    "virtual_mac_propose",
    "virtual_mac_status",
    "virtual_mac_stop",
];

// A workspace belongs to the conversation that submitted it, independent of
// how much of the conversation fits in a model turn. Do also exits on quit.
#[derive(Default, Clone)]
pub(in crate::assistant) struct Jobs {
    browser: Vec<Option<Uuid>>,
    guest: Vec<Option<Uuid>>,
    cloud: Vec<Option<Uuid>>,
    withdrawn: Option<Uuid>,
}

fn detail(result: &super::ToolResult) -> Option<Value> {
    if result.is_error {
        return None;
    }
    let (_, raw) = result.content.split_once('\n')?;
    serde_json::from_str(raw).ok()
}

pub(in crate::assistant) fn awaiting_review(result: &super::ToolResult) -> bool {
    detail(result).is_some_and(|value| value["state"] == "review")
}

impl Jobs {
    pub(in crate::assistant) fn record(&mut self, name: &str, result: &super::ToolResult) {
        if name == "cloud_computer_withdraw" {
            if let Some(reply) = detail(result).filter(|v| v["state"] == "withdrawn") {
                self.withdrawn = reply["job"].as_str().and_then(|s| Uuid::parse_str(s).ok());
            }
            return;
        }
        let jobs = match name {
            "cloud_research_propose" | "cloud_computer_propose" => &mut self.cloud,
            "browser_propose" => &mut self.browser,
            "virtual_mac_propose" => &mut self.guest,
            _ => return,
        };
        let id = detail(result).and_then(|reply| {
            if reply["state"]
                != (if name.starts_with("cloud_") {
                    "review"
                } else {
                    "awaiting_user"
                })
            {
                return None;
            }
            Uuid::parse_str(reply["job"].as_str()?).ok()
        });
        // Preserve failure as a barrier. "Stop my last" must never silently
        // select an earlier task if submission failed or timed out.
        jobs.push(id);
        if jobs.len() > 64 {
            jobs.remove(0);
        }
    }

    fn list(&self, name: &str) -> &[Option<Uuid>] {
        match name {
            "browser_status" | "browser_stop" => &self.browser,
            "virtual_mac_status" | "virtual_mac_stop" => &self.guest,
            "cloud_computer_status" | "cloud_computer_withdraw" => &self.cloud,
            _ => &[],
        }
    }
}

pub(in crate::assistant) enum Direct {
    Call(&'static str, Value),
    Explain(&'static str),
}

// Full names come before suffixes such as Virginia. An explicit comma
// disambiguates a city that ends in "West" or "North".
fn freight(text: &str, spoken: bool) -> Option<Direct> {
    const STATES: &[(&str, &str)] = &[
        ("district of columbia", "DC"),
        ("north carolina", "NC"),
        ("south carolina", "SC"),
        ("massachusetts", "MA"),
        ("new hampshire", "NH"),
        ("west virginia", "WV"),
        ("north dakota", "ND"),
        ("pennsylvania", "PA"),
        ("rhode island", "RI"),
        ("south dakota", "SD"),
        ("connecticut", "CT"),
        ("mississippi", "MS"),
        ("california", "CA"),
        ("new jersey", "NJ"),
        ("new mexico", "NM"),
        ("washington", "WA"),
        ("louisiana", "LA"),
        ("minnesota", "MN"),
        ("tennessee", "TN"),
        ("wisconsin", "WI"),
        ("arkansas", "AR"),
        ("colorado", "CO"),
        ("delaware", "DE"),
        ("illinois", "IL"),
        ("kentucky", "KY"),
        ("maryland", "MD"),
        ("michigan", "MI"),
        ("missouri", "MO"),
        ("nebraska", "NE"),
        ("new york", "NY"),
        ("oklahoma", "OK"),
        ("virginia", "VA"),
        ("alabama", "AL"),
        ("arizona", "AZ"),
        ("florida", "FL"),
        ("georgia", "GA"),
        ("indiana", "IN"),
        ("montana", "MT"),
        ("vermont", "VT"),
        ("wyoming", "WY"),
        ("alaska", "AK"),
        ("hawaii", "HI"),
        ("kansas", "KS"),
        ("nevada", "NV"),
        ("oregon", "OR"),
        ("idaho", "ID"),
        ("maine", "ME"),
        ("texas", "TX"),
        ("iowa", "IA"),
        ("ohio", "OH"),
        ("utah", "UT"),
    ];
    static FREIGHT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^find (?:up to )?50 (?:potential )?(pallet|palette|food|materials|agriculture) buyers in ([a-z][a-z ,.'-]{1,82}?)(?:,? research their companies)? and put them (?:in|into) a (?:cloud )?spreadsheet[.!]?$").unwrap()
    });
    let parts = FREIGHT.captures(text)?;
    let category = match &parts[1] {
        "palette" if spoken => "pallet",
        "palette" => return None,
        other => other,
    };
    let location = &parts[2];
    let (city, state) = STATES.iter().find_map(|(full, abbr)| {
        let prefix = location
            .strip_suffix(full)
            .or_else(|| location.strip_suffix(&abbr.to_ascii_lowercase()))?;
        let city = prefix.strip_suffix(' ')?.trim_end_matches(',').trim();
        (!city.is_empty() && !city.contains(',') && city.len() <= 60).then_some((city, *abbr))
    })?;
    Some(Direct::Call(
        "cloud_research_propose",
        json!({
            "city":city.to_ascii_uppercase(), "state":state, "category":category
        }),
    ))
}

// Match only explicit user commands at the start of a spoken or typed turn.
// The native parser resolves each step for review. Never retry via the model.
pub(in crate::assistant) fn direct(text: &str, jobs: &Jobs, spoken: bool) -> Option<Direct> {
    let text = text.trim();
    let lower = text.to_ascii_lowercase();
    let control = match lower.trim_end_matches(['.', '!']) {
        "check my last cloud task" => Some("cloud_computer_status"),
        "withdraw my last cloud request" => Some("cloud_computer_withdraw"),
        "check my last background browser task" => Some("browser_status"),
        "stop my last background browser task" => Some("browser_stop"),
        "check my last virtual mac task" => Some("virtual_mac_status"),
        "stop my last virtual mac task" => Some("virtual_mac_stop"),
        _ => None,
    };
    if let Some(name) = control {
        return Some(match jobs.list(name).last().copied().flatten() {
            Some(id) if name.starts_with("cloud_") && jobs.withdrawn == Some(id) => {
                Direct::Explain("The last cloud request was withdrawn.")
            }
            Some(id) => Direct::Call(name, json!({"job": id})),
            None if name.starts_with("cloud_") => {
                Direct::Explain("Check Cloud computer on the Eavesy website for earlier requests.")
            }
            None => {
                Direct::Explain("I can't identify the last task here. Check Do in the menu bar.")
            }
        });
    }
    if let Some(proposal) = freight(&lower, spoken) {
        return Some(proposal);
    }
    for (prefix, name) in [
        ("in a background browser", "browser_propose"),
        ("in the background browser", "browser_propose"),
        ("in the virtual mac", "virtual_mac_propose"),
        ("in a virtual mac", "virtual_mac_propose"),
    ] {
        let Some(rest) = lower.strip_prefix(prefix) else {
            continue;
        };
        if !rest.starts_with([',', ':', ' ']) {
            continue;
        }
        let steps = text[prefix.len()..].trim_start_matches([',', ':', ' ']);
        let normalized = steps.to_ascii_lowercase();
        if [
            "visit ",
            "open ",
            "search ",
            "calculate ",
            "compute ",
            "type ",
            "write ",
            "click ",
        ]
        .iter()
        .any(|verb| normalized.starts_with(verb))
        {
            return Some(Direct::Call(name, json!({"steps":steps})));
        }
    }
    None
}

pub(in crate::assistant) fn response(name: &str, result: &super::ToolResult) -> String {
    let reply = detail(result).unwrap_or_default();
    if name.starts_with("cloud_") {
        if result.is_error {
            return result
                .content
                .lines()
                .next()
                .unwrap_or("Check the cloud computer.")
                .to_string();
        }
        return cloud::describe(name, &reply);
    }
    let state = reply["state"].as_str().unwrap_or_default();
    let answer = match (name, state) {
        ("browser_propose", "awaiting_user") => {
            "Review the steps in Do and choose Start in private browser."
        }
        ("virtual_mac_propose", "awaiting_user") => {
            "Review the steps in Do, then send them to the virtual Mac and choose Run there."
        }
        (_, "awaiting_user") => "The task is waiting for you in Do.",
        (_, "awaiting_guest") => "Review the task inside the virtual Mac.",
        (_, "running") => {
            if let (Some(step), Some(total)) = (reply["step"].as_u64(), reply["total"].as_u64()) {
                return format!("The browser is on step {step} of {total}.");
            }
            "The task is running."
        }
        (_, "starting") => "The virtual Mac is starting.",
        (_, "paused") => "The task is paused.",
        (_, "finished") => "The task finished.",
        (_, "failed") => "The task failed. Check Do for details.",
        (_, "withdrawn") => "The request was withdrawn.",
        (_, "stopping") => "The task is stopping.",
        (_, "stopped") => "The task stopped.",
        (_, "declined") => "The request was declined.",
        (_, "disconnected") => "The virtual Mac disconnected. Check Do before retrying.",
        _ => "I couldn't confirm that request. Check Do before retrying.",
    };
    answer.into()
}
fn validate(name: &str, input: &Value, jobs: &Jobs) -> Result<(), String> {
    if matches!(name, "cloud_research_propose" | "cloud_computer_propose") {
        // The paired endpoint validates the complete schema before queuing.
        if !input.is_object() || input.to_string().len() > 125 * 1024 {
            return Err("Check the cloud proposal size and format.".into());
        }
        return Ok(());
    }
    if input.as_object().map(|obj| obj.len()) != Some(1) {
        return Err("Expected exactly one workspace argument.".into());
    }
    if name.ends_with("_propose") {
        let steps = input["steps"].as_str().unwrap_or_default();
        if steps.trim().is_empty() || steps.len() > 3000 || steps.chars().any(char::is_control) {
            return Err("Use one plain line of steps up to 3000 bytes.".into());
        }
    } else {
        let job = input["job"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or("Invalid job ID.")?;
        if !jobs.list(name).contains(&Some(job)) {
            if name.starts_with("cloud_") {
                return Err(
                    "Manage older requests in Cloud computer on the Eavesy website.".into(),
                );
            }
            return Err(
                "I can't verify that task in this conversation. Manage older tasks in Do.".into(),
            );
        }
    }
    Ok(())
}

pub(super) fn build(
    app: &AppHandle,
    name: &'static str,
    input: &Value,
    requester: &Requester,
    jobs: &Jobs,
) -> Result<Box<dyn Action>, String> {
    if !matches!(requester, Requester::You { .. }) {
        return Err("Only you can request a workspace here.".into());
    }
    validate(name, input, jobs)?;
    Ok(Box::new(Workspace {
        app: app.clone(),
        name,
        input: input.clone(),
    }))
}

struct Workspace {
    app: AppHandle,
    name: &'static str,
    input: Value,
}

fn report(mut reply: Value) -> Ran {
    // No page contents, even if the user shared text with an MCP client.
    if let Some(fields) = reply.as_object_mut() {
        fields.retain(|key, _| matches!(key.as_str(), "job" | "state" | "step" | "total" | "next"));
    }
    let state = reply["state"]
        .as_str()
        .unwrap_or("unknown")
        .replace('_', " ");
    Ran {
        summary: format!("Workspace {state}"),
        detail: reply,
    }
}

/// Do says why it turned a request down, and then nothing of it has run. Only when it
/// didn't answer is it unclear.
fn unfinished(error: &str) -> String {
    let error = error.trim();
    if ["uncertain", "timed out", "Do input unavailable", "channel closed"].iter().any(|words| error.contains(words)) {
        "Workspace request unconfirmed. Check Do before retrying.".into()
    } else {
        format!("Nothing was started: {error}")
    }
}

impl Action for Workspace {
    fn tool(&self) -> &'static str {
        self.name
    }
    fn facts(&self) -> Facts {
        let tier = if self.name.ends_with("_status") {
            Tier::Look
        } else {
            Tier::Do
        };
        Facts {
            you_only: true,
            // Every one of these waits for your review of its exact steps.
            ..super::plain(tier, 1)
        }
    }
    fn title(&self) -> String {
        self.name.replace('_', " ")
    }
    fn rows(&self) -> Vec<Row> {
        vec![Row {
            id: "workspace".into(),
            label: self.title(),
        }]
    }
    fn run(&self, rows: &[String]) -> Ran {
        if rows.is_empty() {
            return Ran {
                summary: "Skipped workspace request".into(),
                detail: Value::Null,
            };
        }
        if self.name.starts_with("cloud_") {
            return cloud::report(
                self.name,
                tauri::async_runtime::block_on(cloud::request(&self.app, self.name, &self.input)),
            );
        }
        match tauri::async_runtime::block_on(crate::assistant::desktop_control::conversation(
            &self.app,
            self.name,
            &self.input,
        )) {
            Ok(reply) => report(reply),
            Err(error) => Ran {
                summary: unfinished(&error),
                detail: json!({"error":error}),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_do_turned_down_can_be_tried_again() {
        assert_eq!(unfinished("Use 1–12 steps."), "Nothing was started: Use 1–12 steps.");
        for error in ["Submission uncertain. Do not resubmit.", "Do timed out. Check browser_status before retrying.", "Do input unavailable. Check the Do menu before retrying."] {
            assert!(unfinished(error).contains("unconfirmed"), "{error}");
        }
    }

    fn direct(text: &str, jobs: &Jobs) -> Option<Direct> {
        super::direct(text, jobs, false)
    }

    fn result(reply: Value) -> super::super::ToolResult {
        super::super::ToolResult {
            content: report(reply).detail_for_model(),
            is_error: false,
        }
    }

    #[test]
    fn spoken_locations_and_cargo() {
        let words = "Find 50 potential palette buyers in Dallas, Texas, research their companies and put them into a spreadsheet.";
        let Some(Direct::Call(_, input)) = super::direct(words, &Jobs::default(), true) else {
            panic!()
        };
        assert_eq!(
            input,
            json!({"category":"pallet","city":"DALLAS","state":"TX"})
        );
        assert!(direct(words, &Jobs::default()).is_none());
        let Some(Direct::Call(_, input)) = direct(
            "Find 50 food buyers in Charleston West Virginia and put them into a spreadsheet.",
            &Jobs::default(),
        ) else {
            panic!()
        };
        assert_eq!(
            input,
            json!({"category":"food","city":"CHARLESTON","state":"WV"})
        );
    }

    #[test]
    fn freight_to_review_and_scoped_followups() {
        let mut jobs = Jobs::default();
        let Some(Direct::Call(name,args)) = direct("Find 50 potential pallet buyers in Dallas, TX, research their companies and put them into a spreadsheet.",&jobs) else { panic!() };
        assert_eq!(name, "cloud_research_propose");
        assert_eq!(
            args,
            json!({"city":"DALLAS","state":"TX","category":"pallet"})
        );
        let job = Uuid::new_v4();
        jobs.record(name, &result(json!({"state":"review","job":job})));
        for text in [
            "Check my last cloud task.",
            "Withdraw my last cloud request.",
        ] {
            let Some(Direct::Call(tool, params)) = direct(text, &jobs) else {
                panic!()
            };
            assert_eq!(params["job"], json!(job));
            assert!(validate(tool, &params, &jobs).is_ok());
            assert!(validate("browser_stop", &params, &jobs).is_err());
        }
        assert!(direct(
            "Find 50 pallet buyers in Springfield and put them in a spreadsheet",
            &jobs
        )
        .is_none());
        assert!(direct(
            "Do not find 50 pallet buyers in Dallas, TX and put them in a spreadsheet",
            &jobs
        )
        .is_none());
        jobs.record(
            "cloud_computer_withdraw",
            &result(json!({"state":"withdrawn","job":job})),
        );
        assert!(matches!(
            direct("Check my last cloud task.", &jobs),
            Some(Direct::Explain("The last cloud request was withdrawn."))
        ));
        jobs.record(name, &result(json!({"error":"uncertain"})));
        assert!(matches!(
            direct("Withdraw my last cloud request.", &jobs),
            Some(Direct::Explain(_))
        ));
    }

    #[test]
    fn spoken_proposals_and_controls_use_the_matching_workspace() {
        let mut jobs = Jobs::default();
        let browser = Uuid::new_v4();
        let guest = Uuid::new_v4();
        for (text, name, steps, id) in [
            (
                "In a background browser, search Wikipedia for solar energy.",
                "browser_propose",
                "search Wikipedia for solar energy.",
                browser,
            ),
            (
                "In the virtual Mac, calculate 24 times 7 then write the result into text edit.",
                "virtual_mac_propose",
                "calculate 24 times 7 then write the result into text edit.",
                guest,
            ),
        ] {
            let Some(Direct::Call(actual, input)) = direct(text, &jobs) else {
                panic!()
            };
            assert_eq!(actual, name);
            assert_eq!(input["steps"], steps);
            validate(actual, &input, &jobs).unwrap();
            let reply = result(
                json!({"state":"awaiting_user","job":id,"untrustedUserSharedText":"private text"}),
            );
            assert!(!reply.content.contains("private text"));
            assert!(response(name, &reply).contains("Do"));
            jobs.record(name, &reply);
        }
        for _ in 0..250 {
            jobs.record("browser_status", &result(json!({"state":"running"})));
        }
        for (text, name, id) in [
            (
                "Check my last background browser task.",
                "browser_status",
                browser,
            ),
            ("Stop my last virtual Mac task.", "virtual_mac_stop", guest),
        ] {
            let Some(Direct::Call(actual, input)) = direct(text, &jobs) else {
                panic!()
            };
            assert_eq!(actual, name);
            assert_eq!(input["job"], json!(id));
            validate(actual, &input, &jobs).unwrap();
        }
        assert!(validate("virtual_mac_stop", &json!({"job":browser}), &jobs).is_err());
        assert!(validate("browser_stop", &json!({"job":Uuid::new_v4()}), &jobs).is_err());
        jobs.record("browser_propose", &result(json!({"error":"uncertain"})));
        assert!(matches!(
            direct("Stop my last background browser task", &jobs),
            Some(Direct::Explain(_))
        ));
        assert!(validate("browser_stop", &json!({"job":browser}), &Jobs::default()).is_err());
    }

    #[test]
    fn no_shortcut_for_quotes_negation_or_ambiguous_stops() {
        for text in [
            "Don't stop my last virtual Mac task",
            "Stop my last virtual Mac task and send it",
            "What is a virtual Mac?",
            "In the virtual Mac, can I open an app?",
            "Tell me how to say In a background browser, visit example.org",
            "Stop it",
            "Stop my last virtual Mac task?",
        ] {
            assert!(direct(text, &Jobs::default()).is_none());
        }
        assert_eq!(
            response(
                "browser_status",
                &result(json!({"state":"running","step":2,"total":4}))
            ),
            "The browser is on step 2 of 4."
        );
        assert!(
            response("browser_stop", &result(json!({"state":"finished"}))).contains("finished")
        );
    }

    #[test]
    fn only_plain_steps_and_no_review_controls() {
        for steps in ["", "  ", "a\nb", &"🙂".repeat(751)] {
            assert!(
                validate("browser_propose", &json!({"steps":steps}), &Jobs::default()).is_err()
            );
        }
        assert!(validate(
            "virtual_mac_propose",
            &json!({"steps":"Open Calculator"}),
            &Jobs::default()
        )
        .is_ok());
        assert!(validate(
            "browser_propose",
            &json!({"steps":"Visit example.org","approve":true}),
            &Jobs::default()
        )
        .is_err());
        assert!(!NAMES.contains(&"browser_approve"));
    }
}
