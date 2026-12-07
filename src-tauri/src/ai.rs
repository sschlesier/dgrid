//! OpenAI-compatible provider client: validates the provider settings, sends a conversation to
//! `<base URL>/chat/completions` for the assistant's whole reply, and lists the model IDs at
//! `<base URL>/models`.

use std::collections::{BTreeSet, HashSet};
use std::net::IpAddr;
use std::time::Duration;

use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

use crate::error::DgridError;

/// Keyring account under which the provider API key is stored.
pub const API_KEY_ACCOUNT: &str = "ai-provider-api-key";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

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

/// Send the conversation and return the assistant's reply text. Nothing is sent when the
/// settings fail validation. Cancelling the token abandons the request.
pub async fn send_chat(
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
    messages: &[ChatMessage],
    token: &CancellationToken,
) -> Result<String, DgridError> {
    let endpoint = validate(base_url, model, messages)?;

    let request = client()?.post(endpoint).json(&serde_json::json!({
        "model": model.trim(),
        "messages": messages,
    }));
    let request = with_key(request, api_key);

    tokio::select! {
        result = exchange(request) => result,
        _ = token.cancelled() => Err(DgridError::AiCancelled),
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

async fn exchange(request: reqwest::RequestBuilder) -> Result<String, DgridError> {
    fetch_json(request)
        .await?
        .as_ref()
        .and_then(reply_text)
        .ok_or_else(|| DgridError::AiRequest("The AI provider's response had no reply text".into()))
}

/// Send the request and return a successful response's body, `None` when it is not JSON.
async fn fetch_json(
    request: reqwest::RequestBuilder,
) -> Result<Option<serde_json::Value>, DgridError> {
    let response = request.send().await.map_err(|e| {
        DgridError::AiRequest(format!(
            "Could not reach the AI provider: {}",
            error_chain(&e)
        ))
    })?;
    let status = response.status();
    let body = response.text().await.map_err(|e| {
        DgridError::AiRequest(format!(
            "Could not read the AI provider's response: {}",
            error_chain(&e)
        ))
    })?;
    let json: Option<serde_json::Value> = serde_json::from_str(&body).ok();

    if !status.is_success() {
        let detail = json.as_ref().and_then(provider_error_message);
        return Err(DgridError::AiRequest(match detail {
            Some(message) => format!("AI provider returned HTTP {}: {message}", status.as_u16()),
            None => format!("AI provider returned HTTP {}", status.as_u16()),
        }));
    }

    Ok(json)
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

fn reply_text(json: &serde_json::Value) -> Option<String> {
    let content = json
        .get("choices")?
        .get(0)?
        .get("message")?
        .get("content")?
        .as_str()?;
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
        serve(status, vec![body.to_string()], hang, headers).await
    }

    /// Answers the nth request with the nth body, then repeats the last one.
    async fn fake_pages(bodies: &[&str]) -> Fake {
        let bodies = bodies.iter().map(|b| b.to_string()).collect();
        serve(200, bodies, false, "").await
    }

    async fn serve(status: u16, bodies: Vec<String>, hang: bool, headers: &str) -> Fake {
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
                let body = &bodies[(count - 1).min(bodies.len() - 1)];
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

    async fn send(base: &str, model: &str, key: Option<&str>) -> Result<String, DgridError> {
        send_chat(base, model, key, &user("hi"), &CancellationToken::new()).await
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

        let err = send_chat(&fake.base_url, "m", None, &[], &CancellationToken::new())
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

        let err = send_chat(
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

        send_chat(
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

        let err = send_chat(&fake.base_url, "m", None, &user("hi"), &token)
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
}
