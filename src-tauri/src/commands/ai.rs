use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::acp::bridge::Bridge;
use crate::acp::client::{self, Offer, SessionError};
use crate::acp::discover::{self, AgentCommand, AgentInfo};
use crate::acp::lookups::Lookups;
use crate::ai::{self, ChatEvent, ChatMessage, ChatOutcome, ModelList, API_KEY_ACCOUNT};
use crate::ai_tools::{MetadataTools, ToolHost};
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
    let tools = match &request.tool_scope {
        Some(scope) => Some(metadata_tools(&state.pool, scope).await),
        None => None,
    };
    if let Some(choice) = &request.agent {
        // A closed webview has nobody left to tell.
        let result = ask_agent(
            choice,
            &request,
            tools.as_ref(),
            &|event| drop(on_event.send(event)),
            &token,
        )
        .await;
        cancellation::release(&state.ai_tokens, request_id, &token).await;
        return result;
    }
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

/// The program that serves DGrid's tools to a local agent: DGrid itself. Windows has none yet.
fn tool_server() -> Option<PathBuf> {
    if cfg!(unix) {
        std::env::current_exe().ok()
    } else {
        None
    }
}

async fn ask_agent<H: ToolHost>(
    choice: &AgentChoice,
    request: &AiChatRequest,
    tools: Option<&H>,
    on_event: &(dyn Fn(ChatEvent) + Send + Sync),
    token: &CancellationToken,
) -> Result<ChatOutcome, DgridError> {
    let agent = resolve_agent(choice)?;
    ask_with(&agent, request, tools, tool_server(), on_event, token).await
}

/// The tools and the way to them. None when this computer has no tool server, and an error
/// when it has one but the channel to it cannot be made.
fn offer<'a, H: ToolHost>(
    tools: &'a H,
    program: Option<PathBuf>,
    on_event: &'a (dyn Fn(ChatEvent) + Send + Sync),
    open: impl FnOnce(&Value) -> std::io::Result<Bridge>,
) -> Result<Option<Offer<'a, H>>, DgridError> {
    let Some(program) = program else {
        return Ok(None);
    };
    let definitions = tools.definitions();
    let bridge = open(&definitions).map_err(|e| {
        DgridError::AiRequest(format!("Could not open the channel for DGrid's tools: {e}"))
    })?;
    Ok(Some(Offer {
        lookups: Lookups::new(tools, bridge, on_event),
        program,
        tools: definitions
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| Some(tool.pointer("/function/name")?.as_str()?.to_string()))
            .collect(),
    }))
}

async fn ask_with<H: ToolHost>(
    agent: &AgentCommand,
    request: &AiChatRequest,
    tools: Option<&H>,
    program: Option<PathBuf>,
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
    let offer = match tools {
        Some(tools) => offer(tools, program, on_event, Bridge::open)?,
        None => None,
    };
    let mut tools_unavailable = tools.is_some() && offer.is_none();
    if tools_unavailable {
        on_event(ChatEvent::ToolsUnavailable);
    }
    let answer = client::ask(agent, &request.messages, offer, token)
        .await
        .map_err(|e| e.into_dgrid(agent))?;
    if answer.tools_ignored {
        tools_unavailable = true;
        on_event(ChatEvent::ToolsUnavailable);
    }
    Ok(ChatOutcome {
        reply: answer.reply,
        tool_calls: answer.tool_calls,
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
    use crate::ai::ToolCall;
    use crate::ai_tools::ToolResult;
    use crate::keyring::MemoryPasswordStorage;
    use serde_json::json;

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

    /// Tools that must not be asked for anything.
    struct Unused;

    impl ToolHost for Unused {
        fn definitions(&self) -> Value {
            json!([])
        }

        async fn run(&self, name: &str, _arguments: &str) -> ToolResult {
            panic!("{name} was run")
        }
    }

    /// What one question to an agent did.
    struct Asked {
        outcome: Result<ChatOutcome, DgridError>,
        events: Vec<ChatEvent>,
    }

    async fn ask<H: ToolHost>(
        agent: &AgentCommand,
        tools: Option<&H>,
        program: Option<PathBuf>,
        token: &CancellationToken,
        question: &str,
    ) -> Asked {
        let events = std::sync::Mutex::new(Vec::new());
        let mut request = agent_request(None);
        request.messages[0].content = question.into();
        let outcome = ask_with(
            agent,
            &request,
            tools,
            program,
            &|event| events.lock().unwrap().push(event),
            token,
        )
        .await;
        Asked {
            outcome,
            events: events.into_inner().unwrap(),
        }
    }

    /// Windows has no tool server, which is what a `program` of None stands for.
    #[tokio::test]
    async fn without_a_tool_server_the_agent_is_offered_none_and_the_user_is_told() {
        let agent = fake_agent("tools");

        let asked = ask(&agent, Some(&Unused), None, &CancellationToken::new(), "hi").await;

        let outcome = asked.outcome.unwrap();
        assert_eq!(outcome.reply, "No tools");
        assert!(outcome.tools_unavailable);
        assert!(outcome.tool_calls.is_empty());
        assert_eq!(asked.events, [ChatEvent::ToolsUnavailable]);
    }

    #[tokio::test]
    async fn a_channel_that_cannot_be_made_fails_the_question_with_the_reason() {
        let result = offer(&Unused, Some("/app/dgrid".into()), &|_| (), |_| {
            Err(std::io::Error::other("no room for a socket"))
        });

        let Err(error) = result else {
            panic!("expected an error");
        };
        assert!(
            error.to_string().contains("no room for a socket"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn a_question_without_tools_offers_none_and_gets_no_notice() {
        let agent = fake_agent("tools");

        let asked = ask(
            &agent,
            None::<&Unused>,
            Some("/no/program".into()),
            &CancellationToken::new(),
            "hi",
        )
        .await;

        let outcome = asked.outcome.unwrap();
        assert_eq!(outcome.reply, "No tools");
        assert!(!outcome.tools_unavailable);
        assert!(asked.events.is_empty());
    }

    /// The tool server and a fake agent that uses it, against a real MongoDB.
    #[cfg(unix)]
    mod with_tools {
        use super::*;
        use crate::pool::MongoConnectionOptions;
        use mongodb::bson::{doc, Document};
        use std::path::Path;

        /// The DGrid binary, which `tests/mcp_server.rs` makes `cargo test` build.
        fn dgrid() -> PathBuf {
            // The test runs from below the profile folder's `deps` or `build`.
            let test = std::env::current_exe().unwrap();
            let profile = test
                .ancestors()
                .find(|dir| dir.ends_with("deps") || dir.ends_with("build"))
                .and_then(Path::parent)
                .expect("the test runs from the target folder");
            let binary = profile.join("dgrid");
            assert!(
                binary.is_file(),
                "run the whole `cargo test`: no {binary:?}"
            );
            binary
        }

        struct Agent {
            command: AgentCommand,
            log: PathBuf,
            _dir: tempfile::TempDir,
        }

        impl Agent {
            fn new(options: &[&str]) -> Self {
                let dir = tempfile::tempdir().unwrap();
                let log = dir.path().join("log.jsonl");
                let mut command = fake_agent("tools");
                command
                    .args
                    .extend(["--log".into(), log.to_string_lossy().into_owned()]);
                command.args.extend(options.iter().map(|o| o.to_string()));
                Agent {
                    command,
                    log,
                    _dir: dir,
                }
            }

            fn logged(&self, event: &str) -> Vec<Value> {
                std::fs::read_to_string(&self.log)
                    .unwrap_or_default()
                    .lines()
                    .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                    .filter(|entry| entry["event"] == event)
                    .collect()
            }

            /// The bridge's folder and the MCP server's process id.
            fn server(&self) -> (PathBuf, i32) {
                let started = &self.logged("mcp")[0];
                (
                    PathBuf::from(started["args"][1].as_str().unwrap()),
                    started["pid"].as_i64().unwrap() as i32,
                )
            }

            /// The folder, with its socket and secret, and the server process are gone.
            fn assert_nothing_left(&self) {
                let (folder, pid) = self.server();
                assert!(!folder.exists(), "{folder:?} is left");
                for _ in 0..100 {
                    // SAFETY: signal 0 only checks that the process exists.
                    if unsafe { libc::kill(pid, 0) } != 0 {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
                panic!("the MCP server {pid} is still running");
            }
        }

        async fn seeded(database: &str) -> ConnectionPool {
            let db = crate::test_mongo::client().await.database(database);
            db.drop().await.unwrap();
            for name in ["orders", "users"] {
                db.collection::<Document>(name)
                    .insert_one(doc! { "name": "secret-value" })
                    .await
                    .unwrap();
            }
            let pool = ConnectionPool::new();
            let options = MongoConnectionOptions {
                uri: crate::test_mongo::uri(),
                database: None,
            };
            pool.connect("conn", options).await.unwrap();
            pool
        }

        async fn tools(pool: &ConnectionPool) -> MetadataTools<'_> {
            MetadataTools::new(pool, "conn", false).await
        }

        async fn ask_agent<H: ToolHost>(agent: &Agent, tools: &H) -> Asked {
            ask(
                &agent.command,
                Some(tools),
                Some(dgrid()),
                &CancellationToken::new(),
                "LOOKUP ai_agent",
            )
            .await
        }

        #[tokio::test]
        async fn the_agent_looks_up_the_database_and_the_reply_is_what_follows() {
            let pool = seeded("ai_agent").await;
            let tools = tools(&pool).await;
            for wording in ["adapter", "solid"] {
                let agent = Agent::new(&["--wording", wording]);

                let asked = ask_agent(&agent, &tools).await;

                let outcome = asked.outcome.unwrap();
                assert!(!outcome.tools_unavailable);
                let expected = tools
                    .run("list_collections", r#"{"database":"ai_agent"}"#)
                    .await;
                assert!(expected.content.contains("orders"));
                assert_eq!(outcome.reply, format!("Found: {}", expected.content));
                assert_eq!(
                    outcome.tool_calls,
                    [ToolCall {
                        id: 1,
                        name: "list_collections".into(),
                        arguments: r#"{"database":"ai_agent"}"#.into(),
                        ok: true,
                        result: expected.content.clone(),
                    }]
                );
                assert_eq!(
                    asked.events,
                    [
                        ChatEvent::ToolStart {
                            id: 1,
                            name: "list_collections".into(),
                            arguments: r#"{"database":"ai_agent"}"#.into(),
                        },
                        ChatEvent::ToolEnd {
                            id: 1,
                            ok: true,
                            result: expected.content,
                        },
                    ]
                );
                assert_eq!(
                    agent.logged("permission-answer")[0]["result"]["outcome"]["optionId"],
                    "allow"
                );
                agent.assert_nothing_left();
            }
        }

        #[tokio::test]
        async fn the_agent_is_offered_the_tools_an_api_provider_is() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;
            let agent = Agent::new(&["--calls", "[]"]);

            ask_agent(&agent, &tools).await.outcome.unwrap();

            let offered = agent.logged("tools")[0]["tools"].clone();
            let definitions = tools.definitions();
            assert_eq!(offered.as_array().unwrap().len(), 5);
            for (offered, api) in offered
                .as_array()
                .unwrap()
                .iter()
                .zip(definitions.as_array().unwrap())
            {
                assert_eq!(offered["name"], api["function"]["name"]);
                assert_eq!(offered["description"], api["function"]["description"]);
                assert_eq!(offered["inputSchema"], api["function"]["parameters"]);
            }
        }

        #[tokio::test]
        async fn the_agent_and_server_are_given_no_connection_string_or_secret() {
            let pool = seeded("ai_agent_private").await;
            let tools = tools(&pool).await;
            let agent = Agent::new(&["--calls", "[]"]);

            ask_agent(&agent, &tools).await.outcome.unwrap();

            let told = std::fs::read_to_string(&agent.log).unwrap();
            assert!(!told.contains("mongodb://"), "{told}");
            let started = &agent.logged("mcp")[0];
            assert_eq!(started["env"], json!([]));
            assert_eq!(started["args"].as_array().unwrap().len(), 2);
        }

        #[tokio::test]
        async fn a_failing_call_is_an_error_result_and_the_question_goes_on() {
            let pool = seeded("ai_agent_errors").await;
            let tools = tools(&pool).await;
            let calls = json!([
                { "name": "drop_database", "arguments": {} },
                { "name": "list_collections", "arguments": { "nope": 1 } },
                { "name": "list_collections", "arguments": { "database": "no_such_db" } },
                { "name": "list_collections", "arguments": { "database": "bad.name" } },
            ])
            .to_string();
            let agent = Agent::new(&["--calls", &calls]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            // The unknown tool is not one of DGrid's, so its permission is refused.
            let ran: Vec<_> = outcome.tool_calls.iter().map(|call| call.ok).collect();
            assert_eq!(ran, [false, false, false]);
            assert!(outcome.tool_calls[0].result.contains("Bad arguments"));
            assert!(outcome.tool_calls[1].result.contains("does not exist"));
            assert!(outcome.tool_calls[2].result.contains("MongoDB"));
            for result in agent.logged("result") {
                assert_eq!(result["result"]["isError"], true);
            }
            assert!(outcome.reply.starts_with("Found: "));
        }

        #[tokio::test]
        async fn a_call_after_a_disconnect_is_an_error_result() {
            let pool = seeded("ai_agent_gone").await;
            let tools = tools(&pool).await;
            pool.disconnect("conn").await.unwrap();
            let agent = Agent::new(&[]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            assert_eq!(
                outcome.tool_calls[0].result,
                r#"{"error":"The connection is not connected"}"#
            );
        }

        #[tokio::test]
        async fn calls_past_the_limit_are_not_run() {
            let pool = seeded("ai_agent_limit").await;
            let tools = tools(&pool).await;
            let calls = json!(vec![
                json!({ "name": "list_databases", "arguments": {} });
                22
            ])
            .to_string();
            let agent = Agent::new(&["--calls", &calls]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            let ran = outcome.tool_calls.iter().filter(|call| call.ok).count();
            assert_eq!((ran, outcome.tool_calls.len()), (20, 22));
            assert_eq!(
                outcome.tool_calls[20].result,
                r#"{"error":"Not run: the limit of 20 lookups per question was reached"}"#
            );
        }

        #[tokio::test]
        async fn an_unknown_tool_called_anyway_is_an_error_result() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;
            let calls = r#"[{"name":"drop_database","arguments":{}}]"#;
            let agent = Agent::new(&["--calls", calls, "--wording", "none"]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            assert_eq!(
                outcome.tool_calls[0].result,
                r#"{"error":"Unknown tool 'drop_database'"}"#
            );
            assert_eq!(agent.logged("result")[0]["result"]["isError"], true);
        }

        #[tokio::test]
        async fn text_before_a_call_the_agent_did_not_report_is_left_out() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;
            let calls = r#"[{"name":"list_databases","arguments":{}}]"#;
            let agent = Agent::new(&["--calls", calls, "--silent"]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            assert!(outcome.reply.starts_with("Found: "), "{}", outcome.reply);
        }

        #[tokio::test]
        async fn a_tool_of_the_agents_own_does_not_cut_the_reply() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;
            let agent = Agent::new(&["--calls", "[]", "--native"]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            assert_eq!(outcome.reply, "Let me look. Found: ");
        }

        #[tokio::test]
        async fn text_before_a_reported_call_that_never_arrives_is_left_out() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;
            let calls = r#"[{"name":"list_databases","arguments":{}}]"#;
            let agent = Agent::new(&["--calls", calls, "--report-only"]);

            let outcome = ask_agent(&agent, &tools).await.outcome.unwrap();

            assert_eq!(outcome.reply, "Found: ");
        }

        #[tokio::test]
        async fn a_permission_asked_after_a_cancel_is_refused() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;
            let agent = Agent::new(&["--calls", "[]", "--then", "hang", "--ask-on-cancel"]);
            let token = CancellationToken::new();
            let canceller = token.clone();
            let log = agent.log.clone();
            tokio::spawn(async move {
                while !std::fs::read_to_string(&log).is_ok_and(|log| log.contains("\"held\"")) {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                canceller.cancel();
            });

            let asked = ask(&agent.command, Some(&tools), Some(dgrid()), &token, "hi").await;

            assert!(matches!(asked.outcome, Err(DgridError::AiCancelled)));
            assert_eq!(
                agent.logged("permission-answer")[0]["result"]["outcome"]["optionId"],
                "reject"
            );
        }

        #[tokio::test]
        async fn a_call_still_running_when_the_reply_arrives_is_marked_failed() {
            let agent = Agent::new(&["--calls", ONE_CALL, "--early"]);

            let asked = ask_agent(&agent, &Stuck::default()).await;

            let call = &asked.outcome.unwrap().tool_calls[0];
            let unfinished = r#"{"error":"Not finished before the reply"}"#;
            assert_eq!((call.ok, call.result.as_str()), (false, unfinished));
            assert_eq!(
                asked.events.last(),
                Some(&ChatEvent::ToolEnd {
                    id: 1,
                    ok: false,
                    result: unfinished.into(),
                })
            );
        }

        /// Tools whose calls never finish, and a note of whether one is still running.
        #[derive(Default)]
        struct Stuck {
            running: std::sync::Arc<()>,
        }

        impl ToolHost for Stuck {
            fn definitions(&self) -> Value {
                json!([{ "type": "function", "function": {
                    "name": "list_databases",
                    "description": "",
                    "parameters": { "type": "object" },
                }}])
            }

            async fn run(&self, _name: &str, _arguments: &str) -> ToolResult {
                let _running = self.running.clone();
                std::future::pending().await
            }
        }

        const ONE_CALL: &str = r#"[{"name":"list_databases","arguments":{}}]"#;

        #[tokio::test]
        async fn cancelling_stops_the_call_in_progress_and_leaves_nothing() {
            // This agent's turn does not end on a cancel, so it gets the grace period.
            let agent = Agent::new(&["--calls", ONE_CALL, "--detach"]);
            let tools = Stuck::default();
            let token = CancellationToken::new();
            let canceller = token.clone();
            let running = tools.running.clone();
            let log = agent.log.clone();
            let call_stopped = tokio::spawn(async move {
                let pause = || tokio::time::sleep(std::time::Duration::from_millis(20));
                // The third holder is the call.
                while std::sync::Arc::strong_count(&running) < 3 {
                    pause().await;
                }
                canceller.cancel();
                let cancelled = std::time::Instant::now();
                let started = std::fs::read_to_string(&log).unwrap();
                let folder = started
                    .lines()
                    .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                    .find(|entry| entry["event"] == "mcp")
                    .map(|entry| PathBuf::from(entry["args"][1].as_str().unwrap()))
                    .unwrap();
                while std::sync::Arc::strong_count(&running) > 2 || folder.exists() {
                    pause().await;
                }
                cancelled.elapsed()
            });

            let asked = ask(&agent.command, Some(&tools), Some(dgrid()), &token, "hi").await;

            assert!(matches!(asked.outcome, Err(DgridError::AiCancelled)));
            // As with an API provider, the call is left unfinished.
            assert!(
                matches!(asked.events.as_slice(), [ChatEvent::ToolStart { .. }]),
                "{:?}",
                asked.events
            );
            assert!(call_stopped.await.unwrap() < std::time::Duration::from_secs(1));
            agent.assert_nothing_left();
        }

        #[tokio::test]
        async fn an_agent_that_crashes_leaves_nothing() {
            let pool = seeded("ai_agent_crash").await;
            let tools = tools(&pool).await;
            let agent = Agent::new(&["--then", "exit", "--detach"]);

            let asked = ask_agent(&agent, &tools).await;

            assert!(asked.outcome.is_err());
            agent.assert_nothing_left();
        }

        #[tokio::test]
        async fn a_server_outside_the_agents_group_ends_with_the_question() {
            let pool = seeded("ai_agent_detached").await;
            let tools = tools(&pool).await;
            let agent = Agent::new(&["--detach"]);

            ask_agent(&agent, &tools).await.outcome.unwrap();

            agent.assert_nothing_left();
        }

        #[tokio::test]
        async fn an_agent_that_never_starts_the_server_is_reported() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;

            let asked = ask(
                &fake_agent("reply"),
                Some(&tools),
                Some(Path::new("/unused").into()),
                &CancellationToken::new(),
                "hi",
            )
            .await;

            assert!(asked.outcome.unwrap().tools_unavailable);
            assert_eq!(asked.events, [ChatEvent::ToolsUnavailable]);
        }

        #[tokio::test]
        async fn another_permission_request_is_refused_while_tools_are_offered() {
            let pool = ConnectionPool::new();
            let tools = tools(&pool).await;

            let asked = ask(
                &fake_agent("permission"),
                Some(&tools),
                Some(Path::new("/unused").into()),
                &CancellationToken::new(),
                "hi",
            )
            .await;

            assert!(asked.outcome.unwrap().reply.contains("\"reject\""));
        }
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
