//! OpenAI-compatible provider client: validates the provider settings, sends a conversation to
//! `<base URL>/chat/completions` for the assistant's whole reply, and lists the model IDs at
//! `<base URL>/models`. When tools are offered, the calls the model asks for are run and their
//! results sent back until it replies.

use std::collections::{BTreeSet, HashSet};
use std::net::IpAddr;
use std::time::Duration;

use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

use crate::ai_tools::{ToolHost, ToolResult};
use crate::error::DgridError;

/// Keyring account under which the provider API key is stored.
pub const API_KEY_ACCOUNT: &str = "ai-provider-api-key";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// After this many rounds of tool calls, the model is asked once more without tools.
const MAX_TOOL_ROUNDS: usize = 8;

/// Calls past this many in one send are answered with an error instead of being run.
pub(crate) const MAX_TOOL_CALLS: usize = 20;

/// Stops a provider that keeps reporting further pages from being asked forever.
const MAX_MODEL_PAGES: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

pub fn chat_endpoint(base_url: &str) -> Result<Url, DgridError> {
    endpoint(base_url, "chat/completions")
}

/// Check the base URL and return the endpoint at `suffix` below it. `https` is required,
/// except that `http` is allowed for a loopback host.
fn endpoint(base_url: &str, suffix: &str) -> Result<Url, DgridError> {
    let base = base_url.trim();
    if base.is_empty() {
        return Err(DgridError::Validation("AI base URL is not set".into()));
    }
    let mut url = Url::parse(base)
        .map_err(|e| DgridError::Validation(format!("AI base URL is not a valid URL: {e}")))?;
    match url.scheme() {
        "https" => {}
        "http" if is_loopback(&url) => {}
        "http" => {
            return Err(DgridError::Validation(
                "AI base URL must use https (http is allowed only for localhost)".into(),
            ))
        }
        other => {
            return Err(DgridError::Validation(format!(
                "AI base URL must use https, not {other}"
            )))
        }
    }
    if url.host().is_none() {
        return Err(DgridError::Validation("AI base URL has no host".into()));
    }
    // The base URL is kept in localStorage; credentials belong in the keyring only.
    if !url.username().is_empty() || url.password().is_some() {
        return Err(DgridError::Validation(
            "AI base URL must not contain a username or password".into(),
        ));
    }
    let path = format!("{}/{suffix}", url.path().trim_end_matches('/'));
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => IpAddr::V4(ip).is_loopback(),
        Some(Host::Ipv6(ip)) => IpAddr::V6(ip).is_loopback(),
        None => false,
    }
}

fn validate(base_url: &str, model: &str, messages: &[ChatMessage]) -> Result<Url, DgridError> {
    let endpoint = chat_endpoint(base_url)?;
    if model.trim().is_empty() {
        return Err(DgridError::Validation("AI model is not set".into()));
    }
    if messages.is_empty() {
        return Err(DgridError::Validation(
            "At least one message is required".into(),
        ));
    }
    for message in messages {
        if !matches!(message.role.as_str(), "system" | "user" | "assistant") {
            return Err(DgridError::Validation(format!(
                "Unsupported message role '{}'",
                message.role
            )));
        }
    }
    Ok(endpoint)
}

/// Progress of a send, reported as it happens.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatEvent {
    ToolStart {
        id: u32,
        name: String,
        arguments: String,
    },
    ToolEnd {
        id: u32,
        ok: bool,
        result: String,
    },
    ToolsUnavailable,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ToolCall {
    /// Numbers the calls of one send, matching their events.
    pub id: u32,
    pub name: String,
    pub arguments: String,
    pub ok: bool,
    /// What was sent back to the model.
    pub result: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatOutcome {
    pub reply: String,
    pub tool_calls: Vec<ToolCall>,
    /// The provider rejected the tools, so the reply was made without them.
    pub tools_unavailable: bool,
}

/// Send the conversation and return the assistant's reply, running the tool calls it asks for
/// on the way. Nothing is sent when the settings fail validation. Cancelling the token
/// abandons the request in flight and makes no further tool call or request.
pub async fn send_chat<H: ToolHost>(
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
    messages: &[ChatMessage],
    tools: Option<&H>,
    on_event: &(dyn Fn(ChatEvent) + Send + Sync),
    token: &CancellationToken,
) -> Result<ChatOutcome, DgridError> {
    let endpoint = validate(base_url, model, messages)?;
    let client = client()?;

    let mut conversation: Vec<Value> = messages
        .iter()
        .map(|m| json!({ "role": m.role, "content": m.content }))
        .collect();
    let mut tools = tools;
    let mut tool_calls = Vec::new();
    let mut tools_unavailable = false;
    let mut rounds = 0;
    let mut first = true;
    loop {
        let offered = tools.filter(|_| rounds < MAX_TOOL_ROUNDS);
        let mut body = json!({ "model": model.trim(), "messages": conversation });
        if let Some(host) = offered {
            body["tools"] = host.definitions();
        }
        let request = with_key(client.post(endpoint.clone()).json(&body), api_key);

        let response = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(DgridError::AiCancelled),
            response = fetch_json(request) => response,
        };
        let json = match response {
            Ok(json) => json,
            Err(failure) if first && offered.is_some() && failure.rejects_tools => {
                first = false;
                tools = None;
                tools_unavailable = true;
                on_event(ChatEvent::ToolsUnavailable);
                continue;
            }
            Err(failure) => return Err(failure.error),
        };
        first = false;
        let message = json.as_ref().and_then(reply_message);

        let requested = message
            .and_then(|m| m.get("tool_calls")?.as_array())
            .filter(|calls| !calls.is_empty());
        let (Some(host), Some(message), Some(requested)) = (offered, message, requested) else {
            let reply = message.and_then(reply_text).ok_or_else(|| {
                DgridError::AiRequest("The AI provider's response had no reply text".into())
            })?;
            return Ok(ChatOutcome {
                reply,
                tool_calls,
                tools_unavailable,
            });
        };

        if !requested.iter().all(Value::is_object) {
            return Err(DgridError::AiRequest(
                "The AI provider sent a malformed tool call".into(),
            ));
        }
        rounds += 1;
        let mut turn = message.clone();
        turn["role"] = "assistant".into();
        let mut results = Vec::new();
        for (index, call) in requested.iter().enumerate() {
            if token.is_cancelled() {
                return Err(DgridError::AiCancelled);
            }
            let id = tool_calls.len() as u32 + 1;
            // The result is matched to its call by this ID, which not every provider sends.
            let call_id = match call.get("id").and_then(Value::as_str) {
                Some(call_id) if !call_id.is_empty() => call_id.to_string(),
                _ => {
                    let call_id = format!("call_{id}");
                    turn["tool_calls"][index]["id"] = call_id.clone().into();
                    call_id
                }
            };
            let function = call.get("function");
            let name = function
                .and_then(|f| f.get("name")?.as_str())
                .unwrap_or_default()
                .to_string();
            let arguments = match function.and_then(|f| f.get("arguments")) {
                Some(Value::String(text)) => text.clone(),
                Some(Value::Null) | None => String::new(),
                Some(other) => other.to_string(),
            };

            on_event(ChatEvent::ToolStart {
                id,
                name: name.clone(),
                arguments: arguments.clone(),
            });
            let result = if tool_calls.len() < MAX_TOOL_CALLS {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(DgridError::AiCancelled),
                    result = host.run(&name, &arguments) => result,
                }
            } else {
                ToolResult {
                    ok: false,
                    content: json!({ "error": format!(
                        "Not run: the limit of {MAX_TOOL_CALLS} lookups per question was reached"
                    ) })
                    .to_string(),
                }
            };
            on_event(ChatEvent::ToolEnd {
                id,
                ok: result.ok,
                result: result.content.clone(),
            });

            results.push(
                json!({ "role": "tool", "tool_call_id": call_id, "content": result.content }),
            );
            tool_calls.push(ToolCall {
                id,
                name,
                arguments,
                ok: result.ok,
                result: result.content,
            });
        }
        conversation.push(turn);
        conversation.append(&mut results);
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ModelList {
    /// Sorted by ID, without duplicates.
    pub models: Vec<String>,
    /// The provider reported further pages that could not be followed.
    pub incomplete: bool,
}

/// Return the model IDs the provider lists, across all its pages. Nothing is sent when the
/// base URL fails validation.
pub async fn list_models(base_url: &str, api_key: Option<&str>) -> Result<ModelList, DgridError> {
    let endpoint = endpoint(base_url, "models")?;
    let client = client()?;

    let mut ids = BTreeSet::new();
    let mut cursors = HashSet::new();
    let mut after: Option<String> = None;
    let mut incomplete = true;
    for _ in 0..MAX_MODEL_PAGES {
        let mut url = endpoint.clone();
        if let Some(cursor) = &after {
            url.query_pairs_mut().append_pair("after_id", cursor);
        }
        let json = fetch_json(with_key(client.get(url), api_key)).await?;
        let page = json
            .as_ref()
            .and_then(model_page)
            .ok_or_else(|| DgridError::AiRequest("The AI provider sent no model list".into()))?;
        ids.extend(page.ids);
        if !page.has_more {
            incomplete = false;
            break;
        }
        match page.last_id {
            Some(cursor) if cursors.insert(cursor.clone()) => after = Some(cursor),
            _ => break,
        }
    }
    Ok(ModelList {
        models: ids.into_iter().collect(),
        incomplete,
    })
}

struct ModelPage {
    ids: Vec<String>,
    has_more: bool,
    last_id: Option<String>,
}

/// `None` when the response is not a model list.
fn model_page(json: &serde_json::Value) -> Option<ModelPage> {
    let entries = match json.get("data")? {
        serde_json::Value::Array(entries) => entries.as_slice(),
        // Some Ollama releases send `"data": null` when no models are installed.
        serde_json::Value::Null if json.get("object")? == "list" => &[],
        _ => return None,
    };
    let ids: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry.get("id")?.as_str())
        .filter(|id| !id.trim().is_empty())
        .map(str::to_string)
        .collect();
    if ids.is_empty() && !entries.is_empty() {
        return None;
    }
    Some(ModelPage {
        ids,
        has_more: json.get("has_more").and_then(|v| v.as_bool()) == Some(true),
        last_id: json
            .get("last_id")
            .and_then(|v| v.as_str())
            .map(str::to_string),
    })
}

// Redirects are not followed: a redirect must never carry the key to another URL.
fn client() -> Result<reqwest::Client, DgridError> {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| DgridError::AiRequest(format!("Could not start the AI request: {e}")))
}

fn with_key(request: reqwest::RequestBuilder, api_key: Option<&str>) -> reqwest::RequestBuilder {
    match api_key.filter(|k| !k.is_empty()) {
        Some(key) => request.bearer_auth(key),
        None => request,
    }
}

/// A request the provider did not answer successfully.
struct Failure {
    error: DgridError,
    /// HTTP 400 or 422 with an explanation that mentions tools or functions.
    rejects_tools: bool,
}

impl Failure {
    fn new(message: String) -> Self {
        Failure {
            error: DgridError::AiRequest(message),
            rejects_tools: false,
        }
    }
}

impl From<Failure> for DgridError {
    fn from(failure: Failure) -> Self {
        failure.error
    }
}

/// Send the request and return a successful response's body, `None` when it is not JSON.
async fn fetch_json(request: reqwest::RequestBuilder) -> Result<Option<Value>, Failure> {
    let response = request.send().await.map_err(|e| {
        Failure::new(format!(
            "Could not reach the AI provider: {}",
            error_chain(&e)
        ))
    })?;
    let status = response.status();
    let body = response.text().await.map_err(|e| {
        Failure::new(format!(
            "Could not read the AI provider's response: {}",
            error_chain(&e)
        ))
    })?;
    let json: Option<Value> = serde_json::from_str(&body).ok();

    if !status.is_success() {
        let detail = json.as_ref().and_then(provider_error_message);
        let explanation = detail
            .clone()
            .or_else(|| json.as_ref().map(validation_errors))
            .unwrap_or_default()
            .to_ascii_lowercase();
        let rejects_tools = matches!(status.as_u16(), 400 | 422)
            && (explanation.contains("tool") || explanation.contains("function"));
        return Err(Failure {
            error: DgridError::AiRequest(match detail {
                Some(message) => {
                    format!("AI provider returned HTTP {}: {message}", status.as_u16())
                }
                None => format!("AI provider returned HTTP {}", status.as_u16()),
            }),
            rejects_tools,
        });
    }

    Ok(json)
}

/// The places and messages of a `detail` list of validation errors. Their `input` is left
/// out, as it repeats the request.
fn validation_errors(json: &Value) -> String {
    let entries = json.get("detail").and_then(Value::as_array);
    entries
        .into_iter()
        .flatten()
        .flat_map(|entry| [entry.get("loc"), entry.get("msg")])
        .flatten()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join(" ")
}

/// The provider's explanation, from `error`, `error.message`, `detail` or `message`.
fn provider_error_message(json: &serde_json::Value) -> Option<String> {
    let error = json.get("error");
    [
        error,
        error.and_then(|e| e.get("message")),
        json.get("detail"),
        json.get("message"),
    ]
    .into_iter()
    .filter_map(|value| value?.as_str())
    .map(str::trim)
    .find(|text| !text.is_empty())
    .map(str::to_string)
}

fn reply_message(json: &Value) -> Option<&Value> {
    json.get("choices")?.get(0)?.get("message")
}

fn reply_text(message: &Value) -> Option<String> {
    let content = message.get("content")?.as_str()?;
    (!content.trim().is_empty()).then(|| content.to_string())
}

fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(inner) = source {
        text.push_str(": ");
        text.push_str(&inner.to_string());
        source = inner.source();
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// A fake provider. It records each raw request and answers with `status` and `body`;
    /// with `hang` it reads the request and never answers.
    struct Fake {
        base_url: String,
        requests: Arc<Mutex<Vec<String>>>,
    }

    async fn fake(status: u16, body: &str, hang: bool) -> Fake {
        fake_inner(status, body, hang, "").await
    }

    async fn fake_with_headers(status: u16, body: &str, headers: &str) -> Fake {
        fake_inner(status, body, false, headers).await
    }

    async fn fake_inner(status: u16, body: &str, hang: bool, headers: &str) -> Fake {
        serve(vec![(status, body.to_string())], hang, headers).await
    }

    /// Answers the nth request with the nth body, then repeats the last one.
    async fn fake_pages(bodies: &[&str]) -> Fake {
        let responses = bodies.iter().map(|b| (200, b.to_string())).collect();
        serve(responses, false, "").await
    }

    /// Answers the nth request with the nth status and body, then repeats the last one.
    async fn serve(responses: Vec<(u16, String)>, hang: bool, headers: &str) -> Fake {
        let headers = headers.to_string();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some(split) = text.find("\r\n\r\n") {
                        let length = text[..split]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if text.len() >= split + 4 + length {
                            break;
                        }
                    }
                }
                let count = {
                    let mut seen = recorded.lock().unwrap();
                    seen.push(String::from_utf8_lossy(&raw).to_string());
                    seen.len()
                };
                let (status, body) = &responses[(count - 1).min(responses.len() - 1)];
                if hang {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    continue;
                }
                let response = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        Fake {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            requests,
        }
    }

    fn user(text: &str) -> Vec<ChatMessage> {
        vec![ChatMessage {
            role: "user".into(),
            content: text.into(),
        }]
    }

    const OK_BODY: &str =
        r#"{"choices":[{"message":{"role":"assistant","content":"Hello there"}}]}"#;

    /// Send without tools and return the reply text.
    async fn plain(
        base: &str,
        model: &str,
        key: Option<&str>,
        messages: &[ChatMessage],
        token: &CancellationToken,
    ) -> Result<String, DgridError> {
        let tools = None::<&Scripted>;
        send_chat(base, model, key, messages, tools, &|_| {}, token)
            .await
            .map(|outcome| outcome.reply)
    }

    async fn send(base: &str, model: &str, key: Option<&str>) -> Result<String, DgridError> {
        plain(base, model, key, &user("hi"), &CancellationToken::new()).await
    }

    #[tokio::test]
    async fn sends_path_bearer_key_model_and_messages_and_returns_the_reply() {
        let fake = fake(200, OK_BODY, false).await;

        let reply = send(&fake.base_url, "gpt-test", Some("sk-secret")).await;

        assert_eq!(reply.unwrap(), "Hello there");
        let requests = fake.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let raw = &requests[0];
        assert!(
            raw.starts_with("POST /v1/chat/completions HTTP/1.1"),
            "{raw}"
        );
        assert!(raw
            .to_ascii_lowercase()
            .contains("authorization: bearer sk-secret"));
        let body: serde_json::Value =
            serde_json::from_str(raw.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["model"], "gpt-test");
        assert_eq!(body["messages"][0]["role"], "user");
        assert_eq!(body["messages"][0]["content"], "hi");
    }

    #[tokio::test]
    async fn sends_no_authorization_header_without_a_key() {
        let fake = fake(200, OK_BODY, false).await;

        send(&fake.base_url, "m", None).await.unwrap();

        let raw = fake.requests.lock().unwrap()[0].to_ascii_lowercase();
        assert!(!raw.contains("authorization"));
    }

    #[tokio::test]
    async fn unset_base_url_fails_validation_and_sends_nothing() {
        let fake = fake(200, OK_BODY, false).await;

        let err = send("  ", "m", Some("k")).await.unwrap_err();

        assert!(matches!(err, DgridError::Validation(_)));
        assert!(fake.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unset_model_fails_validation_and_sends_nothing() {
        let fake = fake(200, OK_BODY, false).await;

        let err = send(&fake.base_url, " ", Some("k")).await.unwrap_err();

        assert!(matches!(err, DgridError::Validation(_)));
        assert!(fake.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn non_loopback_http_fails_validation_and_sends_nothing() {
        let fake = fake(200, OK_BODY, false).await;
        let port = fake
            .base_url
            .trim_end_matches("/v1")
            .rsplit(':')
            .next()
            .unwrap()
            .to_string();
        let base = format!("http://example.com:{port}/v1");

        let err = send(&base, "m", Some("k")).await.unwrap_err();

        assert!(matches!(err, DgridError::Validation(_)));
        assert!(fake.requests.lock().unwrap().is_empty());
    }

    #[test]
    fn endpoint_accepts_https_and_loopback_http_only() {
        assert!(chat_endpoint("https://api.openai.com/v1").is_ok());
        assert!(chat_endpoint("http://localhost:11434/v1").is_ok());
        assert!(chat_endpoint("http://127.0.0.1:8080").is_ok());
        assert!(chat_endpoint("http://[::1]:8080/v1").is_ok());
        assert!(chat_endpoint("http://192.168.1.5/v1").is_err());
        assert!(chat_endpoint("http://api.openai.com/v1").is_err());
        assert!(chat_endpoint("ftp://localhost/v1").is_err());
        assert!(chat_endpoint("not a url").is_err());
    }

    #[test]
    fn endpoint_appends_the_chat_path_once() {
        assert_eq!(
            chat_endpoint("https://api.openai.com/v1/")
                .unwrap()
                .as_str(),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            chat_endpoint("https://example.com").unwrap().as_str(),
            "https://example.com/chat/completions"
        );
    }

    #[tokio::test]
    async fn http_error_includes_the_providers_message() {
        let fake = fake(
            401,
            r#"{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}"#,
            false,
        )
        .await;

        let err = send(&fake.base_url, "m", Some("badkey")).await.unwrap_err();

        let text = err.to_string();
        assert!(text.contains("401"), "{text}");
        assert!(text.contains("Incorrect API key provided"), "{text}");
        assert!(!text.contains("badkey"), "the key must not appear: {text}");
    }

    #[tokio::test]
    async fn http_error_without_a_provider_message_still_reads_clearly() {
        let fake = fake(502, "<html>bad gateway</html>", false).await;

        let err = send(&fake.base_url, "m", None).await.unwrap_err();

        assert_eq!(err.to_string(), "AI provider returned HTTP 502");
    }

    #[tokio::test]
    async fn malformed_body_is_an_error() {
        let fake = fake(200, "not json", false).await;

        let err = send(&fake.base_url, "m", None).await.unwrap_err();

        assert!(err.to_string().contains("no reply text"));
    }

    #[tokio::test]
    async fn response_without_reply_text_is_an_error() {
        let fake = fake(200, r#"{"choices":[]}"#, false).await;

        let err = send(&fake.base_url, "m", None).await.unwrap_err();

        assert!(err.to_string().contains("no reply text"));
    }

    #[tokio::test]
    async fn refused_connection_is_an_error() {
        // Bind and drop a listener to get a port nothing listens on.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap().port()
        };

        let err = send(&format!("http://127.0.0.1:{port}/v1"), "m", None)
            .await
            .unwrap_err();

        assert!(err
            .to_string()
            .starts_with("Could not reach the AI provider"));
    }

    #[tokio::test]
    async fn redirects_are_not_followed_so_the_key_goes_nowhere_else() {
        let target = fake(200, OK_BODY, false).await;
        let location = format!("{}/chat/completions", target.base_url);
        let redirecting = fake_with_headers(307, "", &format!("Location: {location}\r\n")).await;

        let err = send(&redirecting.base_url, "m", Some("sk-secret"))
            .await
            .unwrap_err();

        assert_eq!(err.to_string(), "AI provider returned HTTP 307");
        assert!(target.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn empty_message_list_fails_validation_and_sends_nothing() {
        let fake = fake(200, OK_BODY, false).await;

        let err = plain(&fake.base_url, "m", None, &[], &CancellationToken::new())
            .await
            .unwrap_err();

        assert!(matches!(err, DgridError::Validation(_)));
        assert!(fake.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unsupported_role_fails_validation_and_sends_nothing() {
        let fake = fake(200, OK_BODY, false).await;
        let messages = vec![ChatMessage {
            role: "tool".into(),
            content: "x".into(),
        }];

        let err = plain(
            &fake.base_url,
            "m",
            None,
            &messages,
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();

        assert!(matches!(err, DgridError::Validation(_)));
        assert!(fake.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn system_user_and_assistant_roles_are_sent() {
        let fake = fake(200, OK_BODY, false).await;
        let messages: Vec<ChatMessage> = ["system", "user", "assistant", "user"]
            .iter()
            .map(|role| ChatMessage {
                role: role.to_string(),
                content: "x".into(),
            })
            .collect();

        plain(
            &fake.base_url,
            "m",
            None,
            &messages,
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert_eq!(fake.requests.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn empty_key_sends_no_authorization_header() {
        let fake = fake(200, OK_BODY, false).await;

        send(&fake.base_url, "m", Some("")).await.unwrap();

        let raw = fake.requests.lock().unwrap()[0].to_ascii_lowercase();
        assert!(!raw.contains("authorization"));
    }

    #[tokio::test]
    async fn string_valued_error_body_is_reported() {
        let fake = fake(429, r#"{"error":"slow down"}"#, false).await;

        let err = send(&fake.base_url, "m", None).await.unwrap_err();

        assert_eq!(err.to_string(), "AI provider returned HTTP 429: slow down");
    }

    #[tokio::test]
    async fn detail_and_message_error_bodies_are_reported() {
        for body in [
            r#"{"detail":"Bad key"}"#,
            r#"{"message":"Bad key"}"#,
            r#"{"error":{"type":"auth"},"message":"Bad key"}"#,
        ] {
            let fake = fake(401, body, false).await;

            let err = send(&fake.base_url, "m", None).await.unwrap_err();

            assert_eq!(
                err.to_string(),
                "AI provider returned HTTP 401: Bad key",
                "{body}"
            );
        }
    }

    #[tokio::test]
    async fn blank_reply_content_is_an_error() {
        let fake = fake(200, r#"{"choices":[{"message":{"content":"   "}}]}"#, false).await;

        let err = send(&fake.base_url, "m", None).await.unwrap_err();

        assert!(err.to_string().contains("no reply text"));
    }

    #[tokio::test]
    async fn model_is_trimmed_before_sending() {
        let fake = fake(200, OK_BODY, false).await;

        send(&fake.base_url, "  gpt-test  ", None).await.unwrap();

        let raw = fake.requests.lock().unwrap()[0].clone();
        let body: serde_json::Value =
            serde_json::from_str(raw.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["model"], "gpt-test");
    }

    #[test]
    fn endpoint_drops_query_and_fragment() {
        assert_eq!(
            chat_endpoint("https://example.com/v1?x=1#frag")
                .unwrap()
                .as_str(),
            "https://example.com/v1/chat/completions"
        );
    }

    #[test]
    fn endpoint_rejects_credentials_in_the_url() {
        assert!(chat_endpoint("https://user:pass@example.com/v1").is_err());
        assert!(chat_endpoint("https://user@example.com/v1").is_err());
        assert!(chat_endpoint("https://:pass@example.com/v1").is_err());
    }

    #[tokio::test]
    async fn cancelling_returns_a_cancelled_result() {
        let fake = fake(200, OK_BODY, true).await;
        let token = CancellationToken::new();
        let canceller = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            canceller.cancel();
        });

        let err = plain(&fake.base_url, "m", None, &user("hi"), &token)
            .await
            .unwrap_err();

        assert!(matches!(err, DgridError::AiCancelled));
    }

    const MODELS_BODY: &str = r#"{"object":"list","data":[{"id":"zeta"},{"id":"Alpha"},{"id":"  "},{"id":"text-embedding-x"},{"id":"beta"},{"id":"zeta"}]}"#;

    #[tokio::test]
    async fn lists_models_sorted_without_duplicates_sending_path_and_key() {
        let fake = fake(200, MODELS_BODY, false).await;

        let models = list_models(&fake.base_url, Some("sk-secret")).await;

        assert_eq!(
            models.unwrap().models,
            ["Alpha", "beta", "text-embedding-x", "zeta"]
        );
        let requests = fake.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(
            requests[0].starts_with("GET /v1/models HTTP/1.1"),
            "{}",
            requests[0]
        );
        assert!(requests[0]
            .to_ascii_lowercase()
            .contains("authorization: bearer sk-secret"));
    }

    #[tokio::test]
    async fn listing_models_without_a_key_sends_no_authorization_header() {
        let fake = fake(200, MODELS_BODY, false).await;

        list_models(&fake.base_url, None).await.unwrap();
        list_models(&fake.base_url, Some("")).await.unwrap();

        for raw in fake.requests.lock().unwrap().iter() {
            assert!(!raw.to_ascii_lowercase().contains("authorization"));
        }
    }

    #[tokio::test]
    async fn listing_models_applies_the_chat_url_rules_and_sends_nothing() {
        let fake = fake(200, MODELS_BODY, false).await;
        let with_credentials = fake.base_url.replace("http://", "http://user:pass@");

        for base in [
            "",
            "not a url",
            "http://example.com/v1",
            with_credentials.as_str(),
        ] {
            let err = list_models(base, Some("k")).await.unwrap_err();
            assert!(matches!(err, DgridError::Validation(_)), "{base}: {err}");
        }
        assert!(fake.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn listing_models_does_not_follow_redirects() {
        let target = fake(200, MODELS_BODY, false).await;
        let location = format!("{}/models", target.base_url);
        let redirecting = fake_with_headers(307, "", &format!("Location: {location}\r\n")).await;

        let err = list_models(&redirecting.base_url, Some("sk-secret"))
            .await
            .unwrap_err();

        assert_eq!(err.to_string(), "AI provider returned HTTP 307");
        assert!(target.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn listing_models_includes_every_page() {
        let fake = fake_pages(&[
            r#"{"data":[{"id":"c"},{"id":"a b"}],"has_more":true,"last_id":"a b"}"#,
            r#"{"data":[{"id":"b"}],"has_more":true,"last_id":"b"}"#,
            r#"{"data":[{"id":"d"}],"has_more":false,"last_id":"d"}"#,
        ])
        .await;

        let models = list_models(&fake.base_url, Some("k")).await.unwrap();

        assert_eq!(models.models, ["a b", "b", "c", "d"]);
        assert!(!models.incomplete);
        let requests = fake.requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[1].starts_with("GET /v1/models?after_id=a+b HTTP/1.1"));
        assert!(requests[2].starts_with("GET /v1/models?after_id=b HTTP/1.1"));
        assert!(requests[2]
            .to_ascii_lowercase()
            .contains("authorization: bearer k"));
    }

    #[tokio::test]
    async fn a_broken_page_marker_keeps_what_loaded_and_marks_it_incomplete() {
        for body in [
            r#"{"data":[{"id":"a"}],"has_more":true,"last_id":"a"}"#,
            r#"{"data":[{"id":"a"}],"has_more":true}"#,
        ] {
            let fake = fake(200, body, false).await;

            let list = list_models(&fake.base_url, None).await.unwrap();

            assert_eq!(list.models, ["a"], "{body}");
            assert!(list.incomplete, "{body}");
            assert!(fake.requests.lock().unwrap().len() <= 2);
        }
    }

    #[tokio::test]
    async fn an_error_on_a_later_page_fails_the_load() {
        let fake = fake_pages(&[
            r#"{"data":[{"id":"a"}],"has_more":true,"last_id":"a"}"#,
            "not json",
        ])
        .await;

        let err = list_models(&fake.base_url, None).await.unwrap_err();

        assert!(err.to_string().contains("no model list"), "{err}");
    }

    #[tokio::test]
    async fn listing_models_reports_the_providers_error_text() {
        let fake = fake(
            401,
            r#"{"error":{"message":"x-api-key is invalid"}}"#,
            false,
        )
        .await;

        let err = list_models(&fake.base_url, Some("bad")).await.unwrap_err();

        assert_eq!(
            err.to_string(),
            "AI provider returned HTTP 401: x-api-key is invalid"
        );
    }

    #[tokio::test]
    async fn a_response_with_no_model_list_is_an_error() {
        for body in [
            "not json",
            "{}",
            r#"{"data":"x"}"#,
            r#"{"data":null}"#,
            r#"{"data":[{"name":"a"}]}"#,
        ] {
            let fake = fake(200, body, false).await;

            let err = list_models(&fake.base_url, None).await.unwrap_err();

            assert!(err.to_string().contains("no model list"), "{body}: {err}");
        }
    }

    #[tokio::test]
    async fn an_empty_model_list_is_not_an_error() {
        for body in [r#"{"data":[]}"#, r#"{"object":"list","data":null}"#] {
            let fake = fake(200, body, false).await;

            let models = list_models(&fake.base_url, None).await.unwrap();

            assert!(models.models.is_empty(), "{body}");
            assert!(!models.incomplete, "{body}");
        }
    }

    #[tokio::test]
    async fn listing_models_from_an_unreachable_provider_is_an_error() {
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap().port()
        };

        let err = list_models(&format!("http://127.0.0.1:{port}/v1"), None)
            .await
            .unwrap_err();

        assert!(err
            .to_string()
            .starts_with("Could not reach the AI provider"));
    }

    /// Tools that answer without a database and record each call.
    #[derive(Default)]
    struct Scripted {
        calls: Mutex<Vec<(String, String)>>,
        /// Cancelled when a tool runs, as a user would mid-loop.
        cancel_on_run: Option<CancellationToken>,
        /// The tool never finishes.
        hang: bool,
    }

    impl ToolHost for Scripted {
        fn definitions(&self) -> Value {
            json!([{ "type": "function", "function": { "name": "look" } }])
        }

        async fn run(&self, name: &str, arguments: &str) -> ToolResult {
            self.calls
                .lock()
                .unwrap()
                .push((name.into(), arguments.into()));
            if let Some(token) = &self.cancel_on_run {
                token.cancel();
            }
            if self.hang {
                std::future::pending::<()>().await;
            }
            ToolResult {
                ok: name == "look",
                content: format!("result of {name}"),
            }
        }
    }

    fn calls_body(calls: &[(&str, &str)]) -> String {
        let calls: Vec<Value> = calls
            .iter()
            .enumerate()
            .map(|(i, (name, arguments))| {
                json!({ "id": format!("id{i}"), "type": "function",
                        "function": { "name": name, "arguments": arguments } })
            })
            .collect();
        json!({ "choices": [{ "message": {
            "role": "assistant", "content": null, "tool_calls": calls } }] })
        .to_string()
    }

    fn body_of(raw: &str) -> Value {
        serde_json::from_str(raw.split("\r\n\r\n").nth(1).unwrap()).unwrap()
    }

    async fn with_tools(
        fake: &Fake,
        tools: &Scripted,
        token: &CancellationToken,
    ) -> (Result<ChatOutcome, DgridError>, Vec<ChatEvent>) {
        let events = Mutex::new(Vec::new());
        let record = |event| events.lock().unwrap().push(event);
        let result = send_chat(
            &fake.base_url,
            "m",
            None,
            &user("hi"),
            Some(tools),
            &record,
            token,
        )
        .await;
        (result, events.into_inner().unwrap())
    }

    #[tokio::test]
    async fn runs_the_requested_calls_and_returns_their_results_for_a_final_reply() {
        let first = calls_body(&[("look", r#"{"a":"1"}"#), ("other", "{}")]);
        let fake = fake_pages(&[&first, OK_BODY]).await;
        let tools = Scripted::default();

        let (result, events) = with_tools(&fake, &tools, &CancellationToken::new()).await;

        let outcome = result.unwrap();
        assert_eq!(outcome.reply, "Hello there");
        assert!(!outcome.tools_unavailable);
        let calls: Vec<(u32, &str, bool, &str)> = outcome
            .tool_calls
            .iter()
            .map(|c| (c.id, c.name.as_str(), c.ok, c.result.as_str()))
            .collect();
        assert_eq!(
            calls,
            [
                (1, "look", true, "result of look"),
                (2, "other", false, "result of other")
            ]
        );
        assert!(matches!(
            events.as_slice(),
            [
                ChatEvent::ToolStart { id: 1, .. },
                ChatEvent::ToolEnd {
                    id: 1,
                    ok: true,
                    ..
                },
                ChatEvent::ToolStart { id: 2, .. },
                ChatEvent::ToolEnd {
                    id: 2,
                    ok: false,
                    ..
                },
            ]
        ));

        let requests = fake.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(body_of(&requests[0])["tools"], tools.definitions());
        let follow_up = body_of(&requests[1]);
        assert_eq!(follow_up["tools"], tools.definitions());
        let messages = follow_up["messages"].as_array().unwrap();
        assert_eq!(messages[1]["tool_calls"][1]["id"], "id1");
        assert_eq!(
            messages[2],
            json!({ "role": "tool", "tool_call_id": "id0", "content": "result of look" })
        );
        assert_eq!(messages[3]["tool_call_id"], "id1");
    }

    #[tokio::test]
    async fn a_call_without_an_id_is_given_one_and_object_arguments_are_accepted() {
        let first = r#"{"choices":[{"message":{"tool_calls":[{"function":{"name":"look","arguments":{"a":"1"}}}]}}]}"#;
        let fake = fake_pages(&[first, OK_BODY]).await;
        let tools = Scripted::default();

        with_tools(&fake, &tools, &CancellationToken::new())
            .await
            .0
            .unwrap();

        assert_eq!(tools.calls.lock().unwrap()[0].1, r#"{"a":"1"}"#);
        let messages = body_of(&fake.requests.lock().unwrap()[1])["messages"].clone();
        assert_eq!(messages[1]["role"], "assistant");
        assert_eq!(messages[1]["tool_calls"][0]["id"], "call_1");
        assert_eq!(messages[2]["tool_call_id"], "call_1");
    }

    #[tokio::test]
    async fn a_tool_call_that_is_not_an_object_is_an_error() {
        let body =
            r#"{"choices":[{"message":{"tool_calls":[{"function":{"name":"look"}},"look"]}}]}"#;
        let fake = fake(200, body, false).await;
        let tools = Scripted::default();

        let (result, _) = with_tools(&fake, &tools, &CancellationToken::new()).await;

        assert!(result.unwrap_err().to_string().contains("malformed"));
        assert!(tools.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn after_eight_rounds_one_last_request_offers_no_tools() {
        let call = calls_body(&[("look", "{}")]);
        let mut bodies = vec![call.as_str(); 8];
        bodies.push(OK_BODY);
        let fake = fake_pages(&bodies).await;

        let (result, _) = with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

        assert_eq!(result.unwrap().reply, "Hello there");
        let requests = fake.requests.lock().unwrap();
        assert_eq!(requests.len(), 9);
        assert!(requests[..8]
            .iter()
            .all(|r| body_of(r).get("tools").is_some()));
        assert!(body_of(&requests[8]).get("tools").is_none());
    }

    #[tokio::test]
    async fn calls_asked_for_in_the_last_request_are_not_run() {
        let call = calls_body(&[("look", "{}")]);
        let fake = fake(200, &call, false).await;
        let tools = Scripted::default();

        let (result, _) = with_tools(&fake, &tools, &CancellationToken::new()).await;

        assert!(result.unwrap_err().to_string().contains("no reply text"));
        assert_eq!(tools.calls.lock().unwrap().len(), 8);
        assert_eq!(fake.requests.lock().unwrap().len(), 9);
    }

    #[tokio::test]
    async fn no_tools_are_offered_or_run_without_a_tool_host() {
        let call = calls_body(&[("look", "{}")]);
        let fake = fake(200, &call, false).await;

        let err = send(&fake.base_url, "m", None).await.unwrap_err();

        assert!(err.to_string().contains("no reply text"));
        let requests = fake.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(body_of(&requests[0]).get("tools").is_none());
    }

    #[tokio::test]
    async fn cancelling_during_a_tool_call_makes_no_further_call_or_request() {
        let first = calls_body(&[("look", "{}"), ("look", "{}")]);
        let fake = fake_pages(&[&first, OK_BODY]).await;
        let token = CancellationToken::new();
        let tools = Scripted {
            cancel_on_run: Some(token.clone()),
            ..Scripted::default()
        };

        let (result, events) = with_tools(&fake, &tools, &token).await;

        assert!(matches!(result, Err(DgridError::AiCancelled)));
        assert!(matches!(
            events.as_slice(),
            [
                ChatEvent::ToolStart { id: 1, .. },
                ChatEvent::ToolEnd { id: 1, .. }
            ]
        ));
        assert_eq!(tools.calls.lock().unwrap().len(), 1);
        assert_eq!(fake.requests.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_provider_that_rejects_tools_gets_one_retry_without_them() {
        for (status, body) in [
            (
                400,
                r#"{"error":{"message":"This model does not support Tools"}}"#,
            ),
            (422, r#"{"error":"function calling is not enabled"}"#),
            (
                422,
                r#"{"detail":[{"loc":["body","tools"],"msg":"Extra inputs are not permitted"}]}"#,
            ),
        ] {
            let responses = vec![(status, body.into()), (200, OK_BODY.into())];
            let fake = serve(responses, false, "").await;

            let (result, events) =
                with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

            assert!(result.unwrap().tools_unavailable, "{body}");
            assert_eq!(events, [ChatEvent::ToolsUnavailable]);
            let requests = fake.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert!(body_of(&requests[1]).get("tools").is_none());
        }
    }

    #[tokio::test]
    async fn a_retry_that_fails_is_not_retried_again() {
        let fake = fake(400, r#"{"error":"tools are not supported"}"#, false).await;

        let (result, _) = with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

        assert!(result.unwrap_err().to_string().contains("HTTP 400"));
        assert_eq!(fake.requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn other_failures_are_not_retried() {
        for (status, body) in [
            (400, r#"{"error":"context length exceeded"}"#),
            (401, r#"{"error":"tools need a key"}"#),
            (500, r#"{"error":"tool backend crashed"}"#),
            (
                422,
                r#"{"detail":[{"loc":["body","model"],"msg":"bad","input":{"tools":[]}}]}"#,
            ),
        ] {
            let fake = fake(status, body, false).await;

            let (result, events) =
                with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

            assert!(result.is_err(), "{body}");
            assert!(events.is_empty());
            assert_eq!(fake.requests.lock().unwrap().len(), 1, "{body}");
        }
    }

    #[tokio::test]
    async fn a_rejection_after_the_first_request_is_not_retried() {
        let responses = vec![
            (200, calls_body(&[("look", "{}")])),
            (400, r#"{"error":"bad tool message"}"#.into()),
        ];
        let fake = serve(responses, false, "").await;

        let (result, _) = with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

        assert!(result.unwrap_err().to_string().contains("bad tool message"));
        assert_eq!(fake.requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_scripted_metadata_call_returns_real_results_to_the_model() {
        use crate::ai_tools::MetadataTools;
        use crate::pool::{ConnectionPool, MongoConnectionOptions};
        use mongodb::bson::{doc, Document};

        let db = crate::test_mongo::client().await.database("ai_loop");
        db.drop().await.unwrap();
        db.collection::<Document>("orders")
            .insert_one(doc! { "product": "secret-widget" })
            .await
            .unwrap();
        let pool = ConnectionPool::new();
        let options = MongoConnectionOptions {
            uri: crate::test_mongo::uri(),
            database: None,
        };
        pool.connect("conn", options).await.unwrap();
        let tools = MetadataTools::new(&pool, "conn", false).await;
        let first = calls_body(&[(
            "get_fields",
            r#"{"database":"ai_loop","collection":"orders"}"#,
        )]);
        let fake = fake_pages(&[&first, OK_BODY]).await;

        let outcome = send_chat(
            &fake.base_url,
            "m",
            None,
            &user("hi"),
            Some(&tools),
            &|_| {},
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert!(outcome.tool_calls[0].ok);
        let follow_up = fake.requests.lock().unwrap()[1].clone();
        assert!(follow_up.contains("product"), "{follow_up}");
        assert!(!follow_up.contains("secret-widget"));
    }

    #[tokio::test]
    async fn cancelling_abandons_a_tool_call_that_does_not_finish() {
        let first = calls_body(&[("look", "{}")]);
        let fake = fake_pages(&[&first, OK_BODY]).await;
        let token = CancellationToken::new();
        let tools = Scripted {
            cancel_on_run: Some(token.clone()),
            hang: true,
            ..Scripted::default()
        };

        let (result, _) =
            tokio::time::timeout(Duration::from_secs(5), with_tools(&fake, &tools, &token))
                .await
                .expect("the hung tool was not abandoned");

        assert!(matches!(result, Err(DgridError::AiCancelled)));
    }

    #[tokio::test]
    async fn a_send_without_tools_is_never_retried() {
        let fake = fake(400, r#"{"error":"tools are not supported"}"#, false).await;

        send(&fake.base_url, "m", None).await.unwrap_err();

        assert_eq!(fake.requests.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn an_empty_list_of_tool_calls_is_a_plain_reply() {
        let body = r#"{"choices":[{"message":{"content":"Done","tool_calls":[]}}]}"#;
        let fake = fake(200, body, false).await;

        let (result, _) = with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

        assert_eq!(result.unwrap().reply, "Done");
        assert_eq!(fake.requests.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn an_empty_call_id_is_replaced_and_null_arguments_are_empty() {
        let first = r#"{"choices":[{"message":{"tool_calls":[{"id":"","function":{"name":"look","arguments":null}}]}}]}"#;
        let fake = fake_pages(&[first, OK_BODY]).await;
        let tools = Scripted::default();

        with_tools(&fake, &tools, &CancellationToken::new())
            .await
            .0
            .unwrap();

        assert_eq!(tools.calls.lock().unwrap()[0].1, "");
        let messages = body_of(&fake.requests.lock().unwrap()[1])["messages"].clone();
        assert_eq!(messages[2]["tool_call_id"], "call_1");
    }

    #[tokio::test]
    async fn a_failed_call_does_not_stop_the_calls_after_it() {
        let first = calls_body(&[("other", "{}"), ("look", "{}")]);
        let fake = fake_pages(&[&first, OK_BODY]).await;

        let (result, _) = with_tools(&fake, &Scripted::default(), &CancellationToken::new()).await;

        let outcomes: Vec<bool> = result.unwrap().tool_calls.iter().map(|c| c.ok).collect();
        assert_eq!(outcomes, [false, true]);
    }

    #[tokio::test]
    async fn only_twenty_calls_are_run_in_one_send() {
        let twelve = calls_body(&[("look", "{}"); 12]);
        let fake = fake_pages(&[&twelve, &twelve, OK_BODY]).await;
        let tools = Scripted::default();

        let (result, _) = with_tools(&fake, &tools, &CancellationToken::new()).await;

        let calls = result.unwrap().tool_calls;
        assert_eq!(tools.calls.lock().unwrap().len(), 20);
        assert_eq!(calls.len(), 24);
        assert!(calls[19].ok);
        assert!(!calls[20].ok);
        assert!(calls[20].result.contains("limit of 20"));
        let follow_up = body_of(&fake.requests.lock().unwrap()[2]);
        let answered = follow_up["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "tool")
            .count();
        assert_eq!(answered, 24);
    }
}
