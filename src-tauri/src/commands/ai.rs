use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::acp::client::{self, SessionError};
use crate::acp::discover::{self, AgentCommand, AgentInfo};
use crate::ai::{self, ChatEvent, ChatMessage, ChatOutcome, ModelList, API_KEY_ACCOUNT};
use crate::ai_tools::MetadataTools;
use crate::cancellation;
use crate::error::DgridError;
use crate::keyring::PasswordStorage;
use crate::pool::ConnectionPool;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatRequest {
    /// Unused with a local agent.
    #[serde(default)]
    pub base_url: String,
    /// Unused with a local agent.
    #[serde(default)]
    pub model: String,
    /// Answer with this local agent instead of the API provider.
    pub agent: Option<AgentChoice>,
    pub messages: Vec<ChatMessage>,
    /// Key to use instead of the saved one (Test connection with a typed key).
    pub api_key: Option<String>,
    /// Lets `cancel_ai_chat` find this request.
    pub request_id: Option<String>,
    /// Offers the metadata tools for this connection; without it no tools are offered.
    pub tool_scope: Option<ToolScope>,
}

/// Which local agent to start.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AgentChoice {
    /// One of the agents DGrid knows, by id.
    Known { id: String },
    /// A program and its arguments, started directly and not through a shell.
    Custom { command: String },
}

fn resolve_agent(choice: &AgentChoice) -> Result<AgentCommand, DgridError> {
    let dirs = discover::search_dirs();
    match choice {
        AgentChoice::Known { id } => discover::known_command(id, &dirs),
        AgentChoice::Custom { command } => discover::custom_command(command, &dirs),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolScope {
    pub connection_id: String,
    /// Tool errors carry MongoDB's message, which can quote document values.
    #[serde(default)]
    pub error_messages: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelsRequest {
    pub base_url: String,
    /// Key to use instead of the saved one.
    pub api_key: Option<String>,
}

/// A typed key wins over the saved one; the saved key is read only when none was typed.
fn resolve_api_key(
    typed: Option<String>,
    saved: impl FnOnce() -> Option<String>,
) -> Option<String> {
    typed.filter(|k| !k.is_empty()).or_else(saved)
}

async fn metadata_tools<'a>(pool: &'a ConnectionPool, scope: &ToolScope) -> MetadataTools<'a> {
    MetadataTools::new(pool, &scope.connection_id, scope.error_messages).await
}

#[tauri::command]
pub async fn ai_chat(
    state: State<'_, AppState>,
    request: AiChatRequest,
    on_event: Channel<ChatEvent>,
) -> Result<ChatOutcome, DgridError> {
    // Before the keychain read, which can wait on the user: a cancel must not be lost, and
    // the tools must hold the connection as it was when the question was sent.
    let request_id = request.request_id.as_deref();
    let token = cancellation::register(&state.ai_tokens, request_id).await;
    if let Some(choice) = &request.agent {
        // A closed webview has nobody left to tell.
        let result = ask_agent(
            choice,
            &request,
            &|event| drop(on_event.send(event)),
            &token,
        )
        .await;
        cancellation::release(&state.ai_tokens, request_id, &token).await;
        return result;
    }
    let tools = match &request.tool_scope {
        Some(scope) => Some(metadata_tools(&state.pool, scope).await),
        None => None,
    };
    let api_key = resolve_api_key(request.api_key, || state.passwords.get(API_KEY_ACCOUNT));
    let result = ai::send_chat(
        &request.base_url,
        &request.model,
        api_key.as_deref(),
        &request.messages,
        tools.as_ref(),
        // A closed webview has nobody left to tell.
        &|event| drop(on_event.send(event)),
        &token,
    )
    .await;
    cancellation::release(&state.ai_tokens, request_id, &token).await;
    result
}

/// Answer with a local agent. It is offered no tools, so a question that asked for them is told so.
async fn ask_agent(
    choice: &AgentChoice,
    request: &AiChatRequest,
    on_event: &(dyn Fn(ChatEvent) + Send + Sync),
    token: &CancellationToken,
) -> Result<ChatOutcome, DgridError> {
    let agent = resolve_agent(choice)?;
    ask_with(&agent, request, on_event, token).await
}

async fn ask_with(
    agent: &AgentCommand,
    request: &AiChatRequest,
    on_event: &(dyn Fn(ChatEvent) + Send + Sync),
    token: &CancellationToken,
) -> Result<ChatOutcome, DgridError> {
    for message in &request.messages {
        if !matches!(message.role.as_str(), "system" | "user" | "assistant") {
            return Err(DgridError::Validation(format!(
                "Unsupported message role '{}'",
                message.role
            )));
        }
    }
    let tools_unavailable = request.tool_scope.is_some();
    if tools_unavailable {
        on_event(ChatEvent::ToolsUnavailable);
    }
    let reply = client::ask(agent, &request.messages, token)
        .await
        .map_err(|e| e.into_dgrid(agent))?;
    Ok(ChatOutcome {
        reply,
        tool_calls: Vec::new(),
        tools_unavailable,
    })
}

/// The agents DGrid knows, found or not. Starts no agent.
#[tauri::command]
pub async fn list_ai_agents() -> Vec<AgentInfo> {
    discover::list_agents().await
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTestResult {
    /// `ready`, or `signInRequired` when the agent wants the user to sign in first.
    pub status: &'static str,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    /// The agent's own words when it said it is not signed in.
    pub message: Option<String>,
    pub login_commands: Vec<String>,
}

/// Start the agent, open a session and report whether it worked.
#[tauri::command]
pub async fn test_ai_agent(agent: AgentChoice) -> Result<AgentTestResult, DgridError> {
    let command = resolve_agent(&agent)?;
    run_agent_test(&command).await
}

async fn run_agent_test(command: &AgentCommand) -> Result<AgentTestResult, DgridError> {
    match client::test_agent(command, &CancellationToken::new()).await {
        Ok(identity) => Ok(AgentTestResult {
            status: "ready",
            agent_name: identity.name,
            agent_version: identity.version,
            message: None,
            login_commands: Vec::new(),
        }),
        Err(SessionError::SignInRequired(detail)) => Ok(AgentTestResult {
            status: "signInRequired",
            agent_name: None,
            agent_version: None,
            message: Some(detail).filter(|d| !d.is_empty()),
            login_commands: command.login_commands.clone(),
        }),
        Err(other) => Err(other.into_dgrid(command)),
    }
}

#[tauri::command]
pub async fn list_ai_models(
    state: State<'_, AppState>,
    request: AiModelsRequest,
) -> Result<ModelList, DgridError> {
    load_models(state.passwords.as_ref(), request).await
}

async fn load_models(
    passwords: &dyn PasswordStorage,
    request: AiModelsRequest,
) -> Result<ModelList, DgridError> {
    let api_key = resolve_api_key(request.api_key, || passwords.get(API_KEY_ACCOUNT));
    ai::list_models(&request.base_url, api_key.as_deref()).await
}

#[tauri::command]
pub async fn cancel_ai_chat(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), DgridError> {
    if let Some(token) = state.ai_tokens.write().await.remove(&request_id) {
        token.cancel();
    }
    Ok(())
}

/// Whether a key is saved. The key itself is never returned.
#[tauri::command]
pub fn has_ai_api_key(state: State<'_, AppState>) -> bool {
    state.passwords.get(API_KEY_ACCOUNT).is_some()
}

#[tauri::command]
pub fn set_ai_api_key(state: State<'_, AppState>, api_key: String) -> Result<(), DgridError> {
    store_api_key(state.passwords.as_ref(), &api_key)
}

fn store_api_key(passwords: &dyn PasswordStorage, api_key: &str) -> Result<(), DgridError> {
    if api_key.trim().is_empty() {
        return Err(DgridError::Validation("API key is empty".into()));
    }
    passwords.set(API_KEY_ACCOUNT, api_key.trim())
}

#[tauri::command]
pub fn clear_ai_api_key(state: State<'_, AppState>) -> Result<(), DgridError> {
    remove_api_key(state.passwords.as_ref())
}

fn remove_api_key(passwords: &dyn PasswordStorage) -> Result<(), DgridError> {
    passwords.delete(API_KEY_ACCOUNT);
    if passwords.get(API_KEY_ACCOUNT).is_some() {
        return Err(DgridError::Keyring("Failed to remove the API key".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::MemoryPasswordStorage;

    fn fake_agent(mode: &str) -> AgentCommand {
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../scripts/fake-acp-agent.mjs");
        AgentCommand {
            program: discover::find_in("node", &discover::search_dirs()).expect("node"),
            args: vec![script.into(), "--mode".into(), mode.into()],
            label: "Fake agent".into(),
            login_commands: vec!["fake login".into()],
        }
    }

    fn agent_request(tool_scope: Option<ToolScope>) -> AiChatRequest {
        AiChatRequest {
            base_url: String::new(),
            model: String::new(),
            agent: Some(AgentChoice::Custom {
                command: "unused".into(),
            }),
            messages: vec![ChatMessage {
                role: "user".into(),
                content: "hi".into(),
            }],
            api_key: None,
            request_id: None,
            tool_scope,
        }
    }

    #[tokio::test]
    async fn a_question_that_asked_for_tools_is_told_they_are_unavailable() {
        let events = std::sync::Mutex::new(Vec::new());
        let scope = ToolScope {
            connection_id: "c".into(),
            error_messages: false,
        };

        let outcome = ask_with(
            &fake_agent("reply"),
            &agent_request(Some(scope)),
            &|event| events.lock().unwrap().push(event),
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert!(outcome.tools_unavailable);
        assert!(outcome.tool_calls.is_empty());
        assert_eq!(*events.lock().unwrap(), [ChatEvent::ToolsUnavailable]);
    }

    #[tokio::test]
    async fn a_question_without_tools_gets_no_notice() {
        let events = std::sync::Mutex::new(Vec::new());

        let outcome = ask_with(
            &fake_agent("reply"),
            &agent_request(None),
            &|event| events.lock().unwrap().push(event),
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert!(!outcome.tools_unavailable);
        assert!(events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_test_of_a_signed_in_agent_is_ready_with_its_name() {
        let result = run_agent_test(&fake_agent("reply")).await.unwrap();

        assert_eq!(result.status, "ready");
        assert_eq!(result.agent_name.as_deref(), Some("fake-acp-agent"));
        assert_eq!(result.agent_version.as_deref(), Some("1.2.3"));
    }

    #[tokio::test]
    async fn a_test_of_an_agent_that_is_not_signed_in_carries_its_login_commands() {
        let result = run_agent_test(&fake_agent("signin")).await.unwrap();

        assert_eq!(result.status, "signInRequired");
        assert_eq!(result.message.as_deref(), Some("Authentication required"));
        assert_eq!(result.login_commands, ["fake login"]);
    }

    #[tokio::test]
    async fn a_test_of_an_agent_that_cannot_start_is_an_error() {
        let error = run_agent_test(&fake_agent("crash-start"))
            .await
            .unwrap_err();

        assert!(error.to_string().contains("cannot start"), "{error}");
    }

    #[test]
    fn blank_key_is_rejected_and_stores_nothing() {
        let store = MemoryPasswordStorage::new();
        assert!(matches!(
            store_api_key(&store, "   "),
            Err(DgridError::Validation(_))
        ));
        assert!(store.get(API_KEY_ACCOUNT).is_none());
    }

    #[test]
    fn key_is_stored_trimmed() {
        let store = MemoryPasswordStorage::new();
        store_api_key(&store, "  sk-1 \n").unwrap();
        assert_eq!(store.get(API_KEY_ACCOUNT).as_deref(), Some("sk-1"));
    }

    #[test]
    fn remove_deletes_the_key() {
        let store = MemoryPasswordStorage::new();
        store_api_key(&store, "sk-1").unwrap();
        remove_api_key(&store).unwrap();
        assert!(store.get(API_KEY_ACCOUNT).is_none());
    }

    #[test]
    fn remove_errors_when_the_key_is_still_there() {
        struct Stuck;
        impl PasswordStorage for Stuck {
            fn get(&self, _: &str) -> Option<String> {
                Some("sk-1".into())
            }
            fn set(&self, _: &str, _: &str) -> Result<(), DgridError> {
                Ok(())
            }
            fn delete(&self, _: &str) {}
        }
        assert!(matches!(
            remove_api_key(&Stuck),
            Err(DgridError::Keyring(_))
        ));
    }

    #[test]
    fn typed_key_wins_and_the_saved_key_is_not_read() {
        let key = resolve_api_key(Some("typed".into()), || panic!("saved key read"));
        assert_eq!(key.as_deref(), Some("typed"));
    }

    #[test]
    fn saved_key_is_used_without_a_typed_key() {
        assert_eq!(
            resolve_api_key(None, || Some("saved".into())).as_deref(),
            Some("saved")
        );
        assert_eq!(
            resolve_api_key(Some(String::new()), || Some("saved".into())).as_deref(),
            Some("saved")
        );
    }

    #[test]
    fn no_key_anywhere_is_none() {
        assert_eq!(resolve_api_key(None, || None), None);
    }

    /// Load models with `sk-saved` in the keyring and return the request the provider got.
    async fn models_request(typed: Option<&str>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            while !raw.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut buf).await.unwrap();
                assert!(n > 0, "request ended early");
                raw.extend_from_slice(&buf[..n]);
            }
            let body = r#"{"data":[]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&raw).to_ascii_lowercase()
        });
        let store = MemoryPasswordStorage::new();
        store_api_key(&store, "sk-saved").unwrap();
        let request = AiModelsRequest {
            base_url,
            api_key: typed.map(str::to_string),
        };

        load_models(&store, request).await.unwrap();

        server.await.unwrap()
    }

    #[tokio::test]
    async fn loading_models_sends_the_saved_key() {
        let raw = models_request(None).await;
        assert!(raw.contains("authorization: bearer sk-saved"), "{raw}");
    }

    #[tokio::test]
    async fn loading_models_sends_a_typed_key_over_the_saved_one() {
        let raw = models_request(Some("sk-typed")).await;
        assert!(raw.contains("authorization: bearer sk-typed"), "{raw}");
    }

    #[tokio::test]
    async fn the_scope_decides_whether_tool_errors_carry_the_server_message() {
        use crate::ai_tools::ToolHost;
        use crate::pool::MongoConnectionOptions;
        use mongodb::bson::{doc, Document};

        let db = crate::test_mongo::client().await.database("ai_scope");
        db.drop().await.unwrap();
        db.collection::<Document>("users")
            .insert_one(doc! { "email": "secret-address" })
            .await
            .unwrap();
        db.run_command(doc! { "create": "broken", "viewOn": "users",
        "pipeline": [{ "$addFields": { "n": { "$toInt": "$email" } } }] })
            .await
            .unwrap();
        let pool = ConnectionPool::new();
        let options = MongoConnectionOptions {
            uri: crate::test_mongo::uri(),
            database: None,
        };
        pool.connect("conn", options).await.unwrap();
        let arguments = r#"{"database":"ai_scope","collection":"broken"}"#;

        for (scope, quoted) in [
            (r#"{"connectionId":"conn"}"#, false),
            (r#"{"connectionId":"conn","errorMessages":false}"#, false),
            (r#"{"connectionId":"conn","errorMessages":true}"#, true),
        ] {
            let scope: ToolScope = serde_json::from_str(scope).unwrap();
            let tools = metadata_tools(&pool, &scope).await;

            let result = tools.run("get_fields", arguments).await;

            assert!(!result.ok);
            assert_eq!(result.content.contains("secret-address"), quoted);
        }
    }
}
