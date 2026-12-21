//! The client side of the Agent Client Protocol (JSON-RPC over the agent's stdin and stdout):
//! one short session per question or test. DGrid offers the agent no file or terminal, and no
//! tool but its own metadata lookups, served over MCP. It answers the agent's requests with a
//! refusal, except the permission to call one of those lookups.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::discover::AgentCommand;
use super::lookups::{is_dgrid_tool, Lookups};
use super::process::{AgentProcess, FromAgent};
use crate::ai::{ChatMessage, ToolCall};
use crate::ai_tools::ToolHost;
use crate::error::DgridError;

const PROTOCOL_VERSION: u64 = 1;
/// JSON-RPC: the method does not exist.
const METHOD_NOT_FOUND: i64 = -32601;
/// ACP: the agent needs the user to sign in.
const AUTH_REQUIRED: i64 = -32000;
/// How long an agent gets to start and open a session.
const START_LIMIT: Duration = Duration::from_secs(15);
/// How long an agent gets to answer one question.
const ANSWER_LIMIT: Duration = Duration::from_secs(300);
/// How long a cancelled turn gets to finish before the agent is ended.
const CANCEL_GRACE: Duration = Duration::from_secs(3);

/// Tools of Claude Code that its adapter has to switch off by name as well as by `tools: []`.
const CLAUDE_TOOLS: &[&str] = &[
    "Bash",
    "BashOutput",
    "KillShell",
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "Glob",
    "Grep",
    "WebFetch",
    "WebSearch",
    "Task",
];

#[derive(Debug, PartialEq, Eq)]
pub enum SessionError {
    /// The agent says the user has to sign in first (its message, if it sent one).
    SignInRequired(String),
    Cancelled,
    Failed(String),
}

impl SessionError {
    /// The message the user reads, for the agent called `label`.
    pub fn into_dgrid(self, agent: &AgentCommand) -> DgridError {
        match self {
            SessionError::Cancelled => DgridError::AiCancelled,
            SessionError::Failed(message) => DgridError::AiRequest(message),
            SessionError::SignInRequired(detail) => {
                let mut message = format!("{} is not signed in.", agent.label);
                if !agent.login_commands.is_empty() {
                    message.push_str(&format!(
                        " Sign in with `{}` in a terminal, then ask again.",
                        agent.login_commands.join("` or `")
                    ));
                }
                if !detail.is_empty() {
                    message.push_str(&format!(" The agent said: {detail}"));
                }
                DgridError::AiRequest(message)
            }
        }
    }
}

/// What the agent reported when it started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentIdentity {
    pub name: Option<String>,
    pub version: Option<String>,
}

fn request(id: u64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

fn rpc_error(response: &Value) -> Option<(i64, String)> {
    let error = response.get("error")?;
    Some((
        error.get("code").and_then(Value::as_i64).unwrap_or(0),
        error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    ))
}

/// What the client tells the agent about itself: no file or terminal access.
fn initialize_params() -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientCapabilities": {
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
        },
        "clientInfo": {
            "name": "dgrid",
            "title": "DGrid",
            "version": env!("CARGO_PKG_VERSION"),
        },
    })
}

/// `session/new` parameters. A Claude Code adapter also gets its own tools switched off.
fn session_new_params(cwd: &Path, claude: bool, mcp_servers: &[Value]) -> Value {
    let mut params = json!({ "cwd": cwd.to_string_lossy(), "mcpServers": mcp_servers });
    if claude {
        params["_meta"] = json!({ "claudeCode": { "options": {
            "allowDangerouslySkipPermissions": false,
            "tools": [],
            "disallowedTools": CLAUDE_TOOLS,
            "strictMcpConfig": true,
        }}});
    }
    params
}

/// The conversation as prompt blocks: one text block per message, labelled with its role.
fn prompt_blocks(messages: &[ChatMessage]) -> Vec<Value> {
    messages
        .iter()
        .map(|m| {
            let role = match m.role.as_str() {
                "system" => "System",
                "assistant" => "Assistant",
                _ => "User",
            };
            json!({ "type": "text", "text": format!("{role}:\n{}", m.content) })
        })
        .collect()
}

/// The host of a request that offers no tools.
enum NoTools {}

impl ToolHost for NoTools {
    fn definitions(&self) -> Value {
        match *self {}
    }

    async fn run(&self, _name: &str, _arguments: &str) -> crate::ai_tools::ToolResult {
        match *self {}
    }
}

/// A folder of DGrid's own for the agent to run in; it is empty and removed afterwards.
struct Workspace(PathBuf);

impl Workspace {
    fn create() -> Result<Self, SessionError> {
        let path = std::env::temp_dir().join(format!("dgrid-agent-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).map_err(|e| {
            SessionError::Failed(format!("Could not make a folder for the agent: {e}"))
        })?;
        Ok(Self(path))
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.0));
    }
}

struct Session {
    process: AgentProcess,
    next_id: u64,
    session_id: Option<String>,
    identity: AgentIdentity,
    /// The names of DGrid's tools offered in this session.
    tools: Vec<String>,
}

/// The text the agent has streamed, and where the reply begins: after its last DGrid call.
#[derive(Default)]
struct Transcript {
    text: String,
    reply_start: usize,
}

impl Transcript {
    fn cut(&mut self) {
        self.reply_start = self.text.len();
    }

    fn reply(&self) -> &str {
        &self.text[self.reply_start..]
    }
}

/// Why waiting for a response ended without one.
enum Wait {
    Done(Result<Value, (i64, String)>),
    Cancelled,
    Timeout,
    Exited,
}

impl Session {
    /// Send a request and wait for its response, answering what the agent asks meanwhile,
    /// running the lookups it makes and adding the text it streams to `text`.
    async fn call<H: ToolHost>(
        &mut self,
        method: &str,
        params: Value,
        limit: Duration,
        token: &CancellationToken,
        text: &mut Transcript,
        mut lookups: Option<&mut Lookups<'_, H>>,
    ) -> Wait {
        self.next_id += 1;
        let id = self.next_id;
        if !self.process.send(&request(id, method, params)).await {
            return Wait::Exited;
        }
        let deadline = tokio::time::sleep(limit);
        tokio::pin!(deadline);
        let mut cancelled_at: Option<tokio::time::Instant> = None;
        loop {
            let grace = async {
                match cancelled_at {
                    Some(at) => tokio::time::sleep_until(at + CANCEL_GRACE).await,
                    None => std::future::pending().await,
                }
            };
            let lookup = async {
                match lookups.as_mut() {
                    Some(lookups) => lookups.next().await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                biased;
                _ = token.cancelled(), if cancelled_at.is_none() => {
                    cancelled_at = Some(tokio::time::Instant::now());
                    if let Some(lookups) = lookups.take() {
                        lookups.cancel();
                    }
                    if let Some(session) = self.session_id.clone() {
                        self.process
                            .send(&notification("session/cancel", json!({ "sessionId": session })))
                            .await;
                    } else {
                        return Wait::Cancelled;
                    }
                }
                _ = grace => return Wait::Cancelled,
                _ = &mut deadline => return Wait::Timeout,
                incoming = self.process.from_agent.recv() => {
                    if let Some(wait) = self.receive(incoming, id, cancelled_at.is_some(), text).await {
                        return wait;
                    }
                }
                finished = lookup => {
                    // What the agent wrote before the call is read before the call is marked.
                    let mut answered = None;
                    while let Ok(incoming) = self.process.from_agent.try_recv() {
                        answered = self.receive(Some(incoming), id, false, text).await;
                        if answered.is_some() {
                            break;
                        }
                    }
                    if let Some(wait) = answered {
                        return wait;
                    }
                    text.cut();
                    finished.send();
                }
            }
        }
    }

    /// One event from the agent's output. Some(wait) when it ends the wait for request `id`.
    async fn receive(
        &mut self,
        incoming: Option<FromAgent>,
        id: u64,
        cancelling: bool,
        text: &mut Transcript,
    ) -> Option<Wait> {
        let message = match incoming {
            Some(FromAgent::Message(message)) => message,
            Some(FromAgent::Exited) | None => return Some(Wait::Exited),
        };
        let result = self.handle(&message, id, cancelling, text).await?;
        Some(if cancelling {
            Wait::Cancelled
        } else {
            Wait::Done(result)
        })
    }

    /// One message from the agent. Some(result) when it is the response to request `id`.
    async fn handle(
        &mut self,
        message: &Value,
        id: u64,
        cancelling: bool,
        text: &mut Transcript,
    ) -> Option<Result<Value, (i64, String)>> {
        let method = message.get("method").and_then(Value::as_str);
        match (method, message.get("id")) {
            (None, Some(response_id)) => {
                if response_id.as_u64() != Some(id) {
                    return None;
                }
                Some(match rpc_error(message) {
                    Some(error) => Err(error),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                })
            }
            (Some("session/update"), None) => {
                if !cancelling {
                    collect_text(message, &mut text.text);
                    if self.starts_dgrid_call(message) {
                        text.cut();
                    }
                }
                None
            }
            (Some(method), Some(request_id)) => {
                let answer = self.answer_request(method, message, cancelling);
                let mut response = json!({ "jsonrpc": "2.0", "id": request_id });
                match answer {
                    Ok(result) => response["result"] = result,
                    Err(code) => {
                        response["error"] =
                            json!({ "code": code, "message": "Not supported by DGrid" });
                    }
                }
                self.process.send(&response).await;
                None
            }
            _ => None,
        }
    }

    /// Whether the update reports the start of a call to one of DGrid's tools.
    fn starts_dgrid_call(&self, message: &Value) -> bool {
        message.pointer("/params/update").is_some_and(|update| {
            update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call")
                && is_dgrid_tool(update, &self.tools)
        })
    }

    /// DGrid's answer to a request from the agent: a call to one of its own tools is allowed
    /// once, every other permission is refused, and nothing else is offered.
    fn answer_request(
        &self,
        method: &str,
        message: &Value,
        cancelling: bool,
    ) -> Result<Value, i64> {
        if method != "session/request_permission" {
            return Err(METHOD_NOT_FOUND);
        }
        let option = |kinds: &[&str]| {
            message
                .pointer("/params/options")
                .and_then(Value::as_array)?
                .iter()
                .find(|o| {
                    o.get("kind")
                        .and_then(Value::as_str)
                        .is_some_and(|kind| kinds.contains(&kind))
                })?
                .get("optionId")?
                .as_str()
        };
        let allow = !cancelling
            && message
                .pointer("/params/toolCall")
                .is_some_and(|call| is_dgrid_tool(call, &self.tools));
        let chosen = allow
            .then(|| option(&["allow_once"]))
            .flatten()
            .or_else(|| option(&["reject_once", "reject_always"]));
        Ok(match chosen {
            Some(option_id) => {
                json!({ "outcome": { "outcome": "selected", "optionId": option_id } })
            }
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        })
    }

    fn failure(&self, what: &str) -> SessionError {
        let tail = self.process.stderr_tail();
        let mut message = format!("The agent {what}");
        if !tail.trim().is_empty() {
            message.push_str(&format!(". It printed: {}", tail.trim()));
        }
        SessionError::Failed(message)
    }

    fn rpc_failure(&self, (code, message): (i64, String)) -> SessionError {
        if code == AUTH_REQUIRED {
            return SessionError::SignInRequired(message);
        }
        if message.is_empty() {
            SessionError::Failed(format!("The agent returned an error (code {code})"))
        } else {
            SessionError::Failed(format!("The agent returned an error: {message}"))
        }
    }

    async fn wait_failure(&self, wait: Wait, step: &str) -> SessionError {
        match wait {
            Wait::Done(Err(error)) => self.rpc_failure(error),
            Wait::Done(Ok(_)) => SessionError::Failed(format!("The agent sent no {step}")),
            Wait::Cancelled => SessionError::Cancelled,
            Wait::Timeout => SessionError::Failed(format!("The agent took too long to {step}")),
            Wait::Exited => self.failure(&format!("ended before it could {step}")),
        }
    }
}

fn collect_text(message: &Value, text: &mut String) {
    let update = message.pointer("/params/update");
    let is_message = update
        .and_then(|u| u.get("sessionUpdate"))
        .and_then(Value::as_str)
        == Some("agent_message_chunk");
    if !is_message {
        return;
    }
    if let Some(chunk) = update
        .and_then(|u| u.pointer("/content/text"))
        .and_then(Value::as_str)
    {
        text.push_str(chunk);
    }
}

/// Start the agent, say hello and open a session, and run `turn` on it. The agent and
/// everything it started are ended before this returns, whatever the outcome.
async fn with_session<T>(
    agent: &AgentCommand,
    token: &CancellationToken,
    mcp_servers: &[Value],
    turn: impl AsyncFnOnce(&mut Session) -> Result<T, SessionError>,
) -> Result<T, SessionError> {
    let workspace = Workspace::create()?;
    let process = AgentProcess::spawn(&agent.program, &agent.args, &workspace.0)
        .map_err(SessionError::Failed)?;
    let mut session = Session {
        process,
        next_id: 0,
        session_id: None,
        identity: AgentIdentity {
            name: None,
            version: None,
        },
        tools: Vec::new(),
    };
    let result = async {
        let mut unused = Transcript::default();
        let wait = session
            .call(
                "initialize",
                initialize_params(),
                START_LIMIT,
                token,
                &mut unused,
                None::<&mut Lookups<'_, NoTools>>,
            )
            .await;
        let Wait::Done(Ok(init)) = wait else {
            return Err(session.wait_failure(wait, "start").await);
        };
        session.identity = AgentIdentity {
            name: init
                .pointer("/agentInfo/name")
                .and_then(Value::as_str)
                .map(str::to_string),
            version: init
                .pointer("/agentInfo/version")
                .and_then(Value::as_str)
                .map(str::to_string),
        };

        let wait = session
            .call(
                "session/new",
                session_new_params(&workspace.0, agent.is_claude_adapter(), mcp_servers),
                START_LIMIT,
                token,
                &mut unused,
                None::<&mut Lookups<'_, NoTools>>,
            )
            .await;
        let Wait::Done(Ok(created)) = wait else {
            return Err(session.wait_failure(wait, "open a session").await);
        };
        session.session_id = created
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::to_string);
        if session.session_id.is_none() {
            return Err(SessionError::Failed(
                "The agent did not open a session".into(),
            ));
        }
        turn(&mut session).await
    }
    .await;
    session.process.shutdown().await;
    drop(workspace);
    result
}

/// Start the agent and open a session, to see that it works.
pub async fn test_agent(
    agent: &AgentCommand,
    token: &CancellationToken,
) -> Result<AgentIdentity, SessionError> {
    with_session(agent, token, &[], async |session| {
        Ok(session.identity.clone())
    })
    .await
}

/// DGrid's tools for one question, and the program that serves them to the agent.
pub struct Offer<'a, H: ToolHost> {
    pub lookups: Lookups<'a, H>,
    pub program: PathBuf,
    pub tools: Vec<String>,
}

/// What the agent answered.
#[derive(Debug)]
pub struct Answer {
    pub reply: String,
    pub tool_calls: Vec<ToolCall>,
    /// The agent was offered tools and never started the server that has them.
    pub tools_ignored: bool,
}

/// Ask the agent the conversation and return its reply: the text after its last DGrid call.
pub async fn ask<H: ToolHost>(
    agent: &AgentCommand,
    messages: &[ChatMessage],
    offer: Option<Offer<'_, H>>,
    token: &CancellationToken,
) -> Result<Answer, SessionError> {
    let (mut lookups, mcp_servers, tools) = match offer {
        Some(offer) => {
            let server = offer.lookups.mcp_server(&offer.program);
            (Some(offer.lookups), vec![server], offer.tools)
        }
        None => (None, Vec::new(), Vec::new()),
    };
    with_session(agent, token, &mcp_servers, async move |session| {
        session.tools = tools;
        let session_id = session.session_id.clone().unwrap_or_default();
        let params = json!({ "sessionId": session_id, "prompt": prompt_blocks(messages) });
        let mut text = Transcript::default();
        let wait = session
            .call(
                "session/prompt",
                params,
                ANSWER_LIMIT,
                token,
                &mut text,
                lookups.as_mut(),
            )
            .await;
        // No tool is reachable once the question has its answer.
        let offered = lookups.is_some();
        let (tool_calls, started) = lookups.take().map(Lookups::finish).unwrap_or_default();
        match wait {
            Wait::Done(Ok(result))
                if result.get("stopReason").and_then(Value::as_str) == Some("refusal") =>
            {
                Err(SessionError::Failed("The agent refused to answer".into()))
            }
            Wait::Done(Ok(result))
                if result.get("stopReason").and_then(Value::as_str) == Some("max_tokens") =>
            {
                Err(SessionError::Failed(
                    "The agent's reply was cut off before it finished".into(),
                ))
            }
            Wait::Done(Ok(_)) if !text.reply().trim().is_empty() => Ok(Answer {
                reply: text.reply().to_string(),
                tool_calls,
                tools_ignored: offered && !started,
            }),
            Wait::Done(Ok(_)) => Err(SessionError::Failed(
                "The agent finished without any reply text".into(),
            )),
            Wait::Exited => Err(session.failure("ended before it finished answering")),
            other => Err(session.wait_failure(other, "answer").await),
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::discover::{find_in, search_dirs};

    struct Fake {
        command: AgentCommand,
        log: PathBuf,
        _dir: tempfile::TempDir,
    }

    impl Fake {
        fn new(mode: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("log.jsonl");
            let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../scripts/fake-acp-agent.mjs");
            let node = find_in("node", &search_dirs()).expect("node is needed for the fake agent");
            let command = AgentCommand {
                program: node,
                args: vec![
                    script.into(),
                    "--mode".into(),
                    mode.into(),
                    "--log".into(),
                    log.to_string_lossy().into_owned(),
                ],
                label: "Fake agent".into(),
                login_commands: vec!["fake login".into()],
            };
            Fake {
                command,
                log,
                _dir: dir,
            }
        }

        fn log(&self) -> Vec<Value> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect()
        }

        fn received(&self, method: &str) -> Vec<Value> {
            self.log()
                .into_iter()
                .filter(|e| e["event"] == "received" && e["method"] == method)
                .map(|e| e["params"].clone())
                .collect()
        }

        async fn ask(&self, messages: &[ChatMessage]) -> Result<String, SessionError> {
            ask_plain(&self.command, messages, &CancellationToken::new()).await
        }
    }

    async fn ask_plain(
        agent: &AgentCommand,
        messages: &[ChatMessage],
        token: &CancellationToken,
    ) -> Result<String, SessionError> {
        ask(agent, messages, None::<Offer<'_, NoTools>>, token)
            .await
            .map(|answer| answer.reply)
    }

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
        }
    }

    fn question() -> Vec<ChatMessage> {
        vec![
            message("system", "Be brief"),
            message("user", "Show users over 26"),
        ]
    }

    /// Whether the process still runs. A killed process stays visible until its parent or
    /// init reaps it, so it gets a moment.
    #[cfg(unix)]
    fn alive(pid: u64) -> bool {
        for _ in 0..50 {
            // SAFETY: signal 0 only checks that the process exists.
            if unsafe { libc::kill(pid as i32, 0) } != 0 {
                return false;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        true
    }

    #[tokio::test]
    async fn a_question_gets_the_agents_reply_text() {
        let fake = Fake::new("reply");

        let reply = fake.ask(&question()).await.unwrap();

        assert_eq!(
            reply,
            "Try this:\n<dgrid-query>\ndb.users.find({ age: { $gt: 26 } })\n</dgrid-query>"
        );
    }

    #[tokio::test]
    async fn the_agent_receives_only_the_chats_messages() {
        let fake = Fake::new("reply");

        fake.ask(&question()).await.unwrap();

        let prompts = fake.received("session/prompt");
        assert_eq!(prompts.len(), 1);
        assert_eq!(
            prompts[0]["prompt"],
            json!([
                { "type": "text", "text": "System:\nBe brief" },
                { "type": "text", "text": "User:\nShow users over 26" },
            ])
        );
        assert_eq!(prompts[0].as_object().unwrap().len(), 2, "{:?}", prompts[0]);
    }

    #[tokio::test]
    async fn the_agent_is_told_it_has_no_file_or_terminal_access() {
        let fake = Fake::new("reply");

        fake.ask(&question()).await.unwrap();

        let init = &fake.received("initialize")[0];
        assert_eq!(init["clientCapabilities"]["fs"]["readTextFile"], false);
        assert_eq!(init["clientCapabilities"]["fs"]["writeTextFile"], false);
        assert_eq!(init["clientCapabilities"]["terminal"], false);
        assert_eq!(fake.received("session/new")[0]["mcpServers"], json!([]));
    }

    #[tokio::test]
    async fn the_agent_runs_in_an_empty_folder_that_is_removed_afterwards() {
        let fake = Fake::new("reply");

        fake.ask(&question()).await.unwrap();

        let cwd = PathBuf::from(fake.received("session/new")[0]["cwd"].as_str().unwrap());
        assert!(cwd.starts_with(std::env::temp_dir()));
        assert!(!cwd.exists());
    }

    #[tokio::test]
    async fn a_permission_request_is_refused() {
        let fake = Fake::new("permission");

        let reply = fake.ask(&question()).await.unwrap();

        let answers: Vec<Value> = fake
            .log()
            .into_iter()
            .filter(|e| e["event"] == "permission-answer")
            .collect();
        assert_eq!(
            answers[0]["result"],
            json!({ "outcome": { "outcome": "selected", "optionId": "reject" } })
        );
        assert!(reply.contains("reject"));
    }

    #[tokio::test]
    async fn an_agent_that_is_not_signed_in_says_how_to_sign_in() {
        let fake = Fake::new("signin");

        let error = fake.ask(&question()).await.unwrap_err();

        assert_eq!(
            error,
            SessionError::SignInRequired("Authentication required".into())
        );
        let message = error.into_dgrid(&fake.command).to_string();
        assert!(message.contains("Fake agent is not signed in"), "{message}");
        assert!(message.contains("fake login"), "{message}");
        assert!(message.contains("Authentication required"), "{message}");
    }

    #[tokio::test]
    async fn a_reply_without_text_is_an_error() {
        let error = Fake::new("no-reply").ask(&question()).await.unwrap_err();

        assert_eq!(
            error,
            SessionError::Failed("The agent finished without any reply text".into())
        );
    }

    #[tokio::test]
    async fn an_agent_that_fails_to_start_reports_what_it_printed() {
        let SessionError::Failed(message) =
            Fake::new("crash-start").ask(&question()).await.unwrap_err()
        else {
            panic!("expected a failure");
        };

        assert!(message.contains("ended before it could start"), "{message}");
        assert!(message.contains("fake agent: cannot start"), "{message}");
    }

    #[tokio::test]
    async fn a_program_that_cannot_be_run_is_an_error() {
        let mut fake = Fake::new("reply");
        fake.command.program = PathBuf::from("/no/such/agent");

        let SessionError::Failed(message) = fake.ask(&question()).await.unwrap_err() else {
            panic!("expected a failure");
        };

        assert!(
            message.contains("Could not start /no/such/agent"),
            "{message}"
        );
    }

    #[tokio::test]
    async fn an_agent_that_exits_mid_answer_is_an_error() {
        let SessionError::Failed(message) =
            Fake::new("exit-mid").ask(&question()).await.unwrap_err()
        else {
            panic!("expected a failure");
        };

        assert!(
            message.contains("ended before it finished answering"),
            "{message}"
        );
    }

    #[tokio::test]
    async fn the_agents_own_error_text_reaches_the_user() {
        let error = Fake::new("error").ask(&question()).await.unwrap_err();

        assert_eq!(
            error,
            SessionError::Failed("The agent returned an error: The model is overloaded".into())
        );
    }

    #[tokio::test]
    async fn cancelling_tells_the_agent_to_stop_and_returns_no_reply() {
        let fake = Fake::new("hang");
        let token = CancellationToken::new();
        let canceller = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            canceller.cancel();
        });

        let result = ask_plain(&fake.command, &question(), &token).await;

        assert_eq!(result, Err(SessionError::Cancelled));
        assert_eq!(fake.received("session/cancel").len(), 1);
    }

    #[tokio::test]
    async fn test_agent_opens_a_session_and_reports_who_answered() {
        let fake = Fake::new("reply");

        let identity = test_agent(&fake.command, &CancellationToken::new())
            .await
            .unwrap();

        assert_eq!(identity.name.as_deref(), Some("fake-acp-agent"));
        assert_eq!(identity.version.as_deref(), Some("1.2.3"));
        assert!(fake.received("session/prompt").is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn no_agent_process_or_helper_is_left_after_a_session() {
        let fake = Fake::new("child");

        fake.ask(&question()).await.unwrap();

        let pids = fake
            .log()
            .into_iter()
            .find(|e| e["event"] == "pids")
            .unwrap();
        for who in ["agent", "child"] {
            let pid = pids[who].as_u64().unwrap();
            assert!(!alive(pid), "{who} {pid} is still running");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn no_agent_process_is_left_after_a_cancel_or_a_failure() {
        for mode in ["hang", "exit-mid", "child"] {
            let fake = Fake::new(mode);
            let token = CancellationToken::new();
            token.cancel();

            drop(ask_plain(&fake.command, &question(), &token).await);

            if let Some(pids) = fake.log().into_iter().find(|e| e["event"] == "pids") {
                for who in ["agent", "child"] {
                    assert!(
                        !alive(pids[who].as_u64().unwrap()),
                        "{mode}: {who} left running"
                    );
                }
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_claude_adapter_is_started_with_its_own_tools_off() {
        use std::os::unix::fs::PermissionsExt;
        let fake = Fake::new("reply");
        let bin = tempfile::tempdir().unwrap();
        let adapter = bin.path().join("claude-agent-acp");
        let script = format!(
            "#!/bin/sh\nexec '{}' {}\n",
            fake.command.program.display(),
            fake.command
                .args
                .iter()
                .map(|a| format!("'{a}'"))
                .collect::<Vec<_>>()
                .join(" ")
        );
        std::fs::write(&adapter, script).unwrap();
        std::fs::set_permissions(&adapter, std::fs::Permissions::from_mode(0o755)).unwrap();
        let command = AgentCommand {
            program: adapter,
            args: Vec::new(),
            label: "Claude Code".into(),
            login_commands: Vec::new(),
        };

        ask_plain(&command, &question(), &CancellationToken::new())
            .await
            .unwrap();

        let options = &fake.received("session/new")[0]["_meta"]["claudeCode"]["options"];
        assert_eq!(options["tools"], json!([]));
        assert_eq!(options["strictMcpConfig"], true);
        assert_eq!(options["allowDangerouslySkipPermissions"], false);
        assert!(options["disallowedTools"]
            .as_array()
            .unwrap()
            .contains(&json!("Bash")));
    }

    #[tokio::test]
    async fn another_agent_gets_no_claude_options() {
        let fake = Fake::new("reply");

        fake.ask(&question()).await.unwrap();

        assert!(fake.received("session/new")[0].get("_meta").is_none());
    }

    #[tokio::test]
    async fn a_refusal_is_an_error_not_a_reply() {
        let error = Fake::new("refusal").ask(&question()).await.unwrap_err();

        assert_eq!(
            error,
            SessionError::Failed("The agent refused to answer".into())
        );
    }

    #[tokio::test]
    async fn the_agent_process_runs_in_the_empty_folder_it_was_told() {
        let fake = Fake::new("reply");

        fake.ask(&question()).await.unwrap();

        let told = fake.received("session/new")[0]["cwd"]
            .as_str()
            .unwrap()
            .to_string();
        let ran_in = fake
            .log()
            .into_iter()
            .find(|e| e["event"] == "cwd")
            .unwrap()["cwd"]
            .as_str()
            .unwrap()
            .to_string();
        // The folder is gone by now, and the system may spell its parent differently.
        assert_eq!(Path::new(&ran_in).file_name(), Path::new(&told).file_name());
    }

    #[tokio::test]
    async fn an_agent_that_writes_a_lot_to_stderr_still_answers() {
        let reply = Fake::new("noisy").ask(&question()).await.unwrap();

        assert_eq!(reply, "quiet reply");
    }

    #[tokio::test]
    async fn a_reply_cut_off_at_the_token_limit_is_an_error() {
        let error = Fake::new("cut-off").ask(&question()).await.unwrap_err();

        assert_eq!(
            error,
            SessionError::Failed("The agent's reply was cut off before it finished".into())
        );
    }
}
