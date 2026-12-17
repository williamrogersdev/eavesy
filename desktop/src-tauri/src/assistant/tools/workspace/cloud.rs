//! A paired Mac can prepare a cloud draft. Only the web owner can run it.
use super::Ran;
use serde_json::{json, Value};
use tauri::AppHandle;
use uuid::Uuid;

const UNKNOWN: &str = "I couldn't confirm the cloud request. Check Cloud computer before retrying.";
const SIGN_IN: &str = "Sign in to Eavesy on this Mac to use the cloud computer.";

pub(super) async fn request(
    app: &AppHandle,
    name: &str,
    args: &Value,
) -> Result<Value, &'static str> {
    let credential = crate::settings::device_credential(app).ok_or(SIGN_IN)?;
    let reply = send(&credential, name, args).await;
    if name != "cloud_computer_status" || reply.is_ok() {
        crate::tray::cloud::refresh();
    }
    reply
}

async fn send(
    credential: &crate::settings::Credential,
    name: &str,
    args: &Value,
) -> Result<Value, &'static str> {
    let reply = crate::sync::http_client()
        .map_err(|_| UNKNOWN)?
        .post(crate::base_url::join(
            &credential.base,
            "/api/assistant/computer",
        ))
        .timeout(std::time::Duration::from_secs(20))
        .bearer_auth(&credential.token)
        .json(&json!({"name": name, "args": args}))
        .send()
        .await
        .map_err(|_| UNKNOWN)?;
    match reply.status().as_u16() {
        200 => (),
        401 | 403 => return Err(SIGN_IN),
        400 if name.ends_with("_propose") => {
            return Err(
                "Check the draft format and finish or discard any existing cloud document first.",
            )
        }
        400 | 409 => {
            return Err(
                "Check the current document in Cloud computer. This request may have expired.",
            )
        }
        429 => return Err("Cloud computer request limit reached. Try later."),
        _ => return Err(UNKNOWN),
    }
    let mut data = reply.json::<Value>().await.map_err(|_| UNKNOWN)?;
    let id = data["job"]
        .as_str()
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(UNKNOWN)?;
    if name.ends_with("_propose") {
        if data["state"] != "review" {
            return Err(UNKNOWN);
        }
    } else if args["job"].as_str().and_then(|s| Uuid::parse_str(s).ok()) != Some(id) {
        return Err(UNKNOWN);
    }
    data.as_object_mut().ok_or(UNKNOWN)?.retain(|key, _| {
        matches!(
            key.as_str(),
            "state" | "job" | "saved" | "phase" | "completed" | "total" | "rows" | "failed"
        )
    });
    Ok(data)
}

pub(super) fn report(name: &str, reply: Result<Value, &'static str>) -> Ran {
    match reply {
        Ok(detail) => Ran {
            summary: describe(name, &detail),
            detail,
        },
        Err(error) => Ran {
            summary: error.into(),
            detail: json!({"error": error}),
        },
    }
}

pub(super) fn describe(name: &str, reply: &Value) -> String {
    if let Some(error) = reply["error"].as_str() {
        return error.into();
    }
    let state = reply["state"].as_str().unwrap_or_default();
    if state == "withdrawn" {
        return "The cloud request was withdrawn.".into();
    }
    if name == "cloud_computer_withdraw" && !state.is_empty() && state != "review" {
        return "The cloud task has already left review. Open the cloud computer to manage it."
            .into();
    }
    if state == "review" {
        return if name == "cloud_research_propose" {
            "Open the cloud computer to review the sources before research starts.".into()
        } else {
            "The draft is waiting for your review in Cloud computer.".into()
        };
    }
    let mut line = match state {
        "researching" => "Research is running.",
        "starting" => "The cloud computer is starting.",
        "ready" => "The cloud computer is ready.",
        "sleeping" => "The cloud computer is asleep.",
        "paused" => "Research is paused.",
        "failed" => "The cloud task failed.",
        _ => return UNKNOWN.into(),
    }
    .to_string();
    if let Some(rows) = reply["rows"].as_u64() {
        line.push_str(&format!(" {rows} rows collected."));
        if let Some(failed) = reply["failed"].as_u64().filter(|n| *n > 0) {
            line.push_str(&format!(" Failed sources: {failed}."));
        }
    }
    if let (Some(done), Some(total)) = (reply["completed"].as_u64(), reply["total"].as_u64()) {
        let unit = if reply["phase"].is_string() {
            "edits"
        } else {
            "sources"
        };
        line.push_str(&format!(" {done} of {total} {unit} processed."));
    }
    match reply["phase"].as_str() {
        Some("interrupted") => line.push_str(" Edits were interrupted. Check the saved copy."),
        Some("paused") => line.push_str(" Edits are paused."),
        Some("stopped") => line.push_str(" Edits stopped."),
        Some("complete") => line.push_str(" All edits finished."),
        _ => (),
    }
    if reply["saved"] == true {
        line.push_str(" A saved copy is available.");
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::{
        matchers::{body_json, header, method, path},
        Mock, MockServer, ResponseTemplate,
    };

    #[tokio::test]
    async fn paired_requests_only_return_progress() {
        let server = MockServer::start().await;
        let credential = crate::settings::Credential {
            base: server.uri(),
            token: "fixture".into(),
        };
        let job = Uuid::new_v4();
        let args = json!({"city":"Dallas","state":"TX","category":"pallet"});
        Mock::given(method("POST"))
            .and(path("/api/assistant/computer"))
            .and(header("authorization", "Bearer fixture"))
            .and(body_json(
                json!({"name":"cloud_research_propose","args":args}),
            ))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"job":job,"state":"review","content":"private"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let proposal = send(&credential, "cloud_research_propose", &args)
            .await
            .unwrap();
        assert_eq!(proposal, json!({"job":job,"state":"review"}));
        assert!(describe("cloud_research_propose", &proposal).contains("review"));
    }

    #[test]
    fn starting_is_not_saved_and_withdrawal_is_not_a_stop() {
        let draft = json!({"state":"starting","rows":42,"completed":10,"total":10,"failed":2,"saved":false});
        let status = describe("cloud_computer_status", &draft);
        assert!(
            status.contains("42 rows")
                && status.contains("Failed sources: 2")
                && !status.contains("saved")
        );
        assert!(describe("cloud_computer_withdraw", &draft).contains("already left review"));
    }
}
