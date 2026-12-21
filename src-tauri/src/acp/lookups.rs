//! The tool calls of one question to a local agent: they arrive over the [`Bridge`], run in the
//! question's own future (so ending the question ends them) and are reported as an API
//! provider's calls are.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;

use futures_util::stream::{FuturesUnordered, StreamExt};
use serde_json::{json, Value};
use tokio::sync::oneshot;

use super::bridge::{Bridge, Call, SERVER_NAME};
use crate::ai::{ChatEvent, ToolCall, MAX_TOOL_CALLS};
use crate::ai_tools::{ToolHost, ToolResult};

type Running<'a> =
    Pin<Box<dyn Future<Output = (u32, oneshot::Sender<ToolResult>, ToolResult)> + Send + 'a>>;

pub struct Lookups<'a, H: ToolHost> {
    host: &'a H,
    bridge: Bridge,
    on_event: &'a (dyn Fn(ChatEvent) + Send + Sync),
    calls: Vec<ToolCall>,
    running: FuturesUnordered<Running<'a>>,
    /// The question was cancelled: calls in progress stay unfinished, as an API provider's do.
    cancelled: bool,
}

/// A finished call whose result has not been sent to the agent yet.
pub struct Finished {
    reply: oneshot::Sender<ToolResult>,
    result: ToolResult,
}

impl Finished {
    pub fn send(self) {
        // A closed connection has nobody left to tell.
        drop(self.reply.send(self.result));
    }
}

impl<'a, H: ToolHost> Lookups<'a, H> {
    pub fn new(
        host: &'a H,
        bridge: Bridge,
        on_event: &'a (dyn Fn(ChatEvent) + Send + Sync),
    ) -> Self {
        Lookups {
            host,
            bridge,
            on_event,
            calls: Vec::new(),
            running: FuturesUnordered::new(),
            cancelled: false,
        }
    }

    /// The `mcpServers` entry of `session/new`.
    pub fn mcp_server(&self, program: &Path) -> Value {
        self.bridge.mcp_server(program)
    }

    /// Wait for a call to finish, starting the calls that arrive meanwhile. Safe to drop and
    /// call again.
    pub async fn next(&mut self) -> Finished {
        loop {
            tokio::select! {
                Some(call) = self.bridge.calls.recv() => self.start(call),
                Some((id, reply, result)) = self.running.next() => {
                    self.record(id, &result);
                    return Finished { reply, result };
                }
                else => std::future::pending().await,
            }
        }
    }

    fn start(&mut self, call: Call) {
        let Call {
            name,
            arguments,
            reply,
        } = call;
        let id = self.calls.len() as u32 + 1;
        (self.on_event)(ChatEvent::ToolStart {
            id,
            name: name.clone(),
            arguments: arguments.clone(),
        });
        let allowed = self.calls.len() < MAX_TOOL_CALLS;
        self.calls.push(ToolCall {
            id,
            name: name.clone(),
            arguments: arguments.clone(),
            ok: false,
            result: String::new(),
        });
        let host = self.host;
        self.running.push(Box::pin(async move {
            let result = if allowed {
                host.run(&name, &arguments).await
            } else {
                limit_reached()
            };
            (id, reply, result)
        }));
    }

    fn record(&mut self, id: u32, result: &ToolResult) {
        let call = &mut self.calls[id as usize - 1];
        call.ok = result.ok;
        call.result = result.content.clone();
        (self.on_event)(ChatEvent::ToolEnd {
            id,
            ok: result.ok,
            result: result.content.clone(),
        });
    }

    /// The question was cancelled: stop, and leave the calls in progress unreported.
    pub fn cancel(&mut self) {
        self.cancelled = true;
        self.stop();
    }

    /// Drop the calls in progress and close the bridge, so no tool can be reached.
    pub fn stop(&mut self) {
        self.running.clear();
        self.bridge.close();
    }

    /// Close the bridge and return the calls, and whether the agent ever started the server.
    pub fn finish(mut self) -> (Vec<ToolCall>, bool) {
        self.stop();
        let unfinished: Vec<u32> = self
            .calls
            .iter()
            .filter(|call| call.result.is_empty())
            .map(|call| call.id)
            .collect();
        let report = !self.cancelled;
        for id in unfinished.into_iter().filter(|_| report) {
            let result = error("Not finished before the reply");
            self.record(id, &result);
        }
        (self.calls, self.bridge.started())
    }
}

fn error(message: &str) -> ToolResult {
    ToolResult {
        ok: false,
        content: json!({ "error": message }).to_string(),
    }
}

/// Worded as the API provider's limit is.
fn limit_reached() -> ToolResult {
    error(&format!(
        "Not run: the limit of {MAX_TOOL_CALLS} lookups per question was reached"
    ))
}

/// Whether a tool call, as a permission request or a `tool_call` update describes it, is one of
/// `tools` on DGrid's server. Agents word the title as the full tool name
/// (`mcp__dgrid__list_databases`) or, like the Claude Code adapter, as `dgrid: list_databases`.
/// An MCP tool's kind is `other` or not given, and any other name it carries has to agree.
pub fn is_dgrid_tool(call: &Value, tools: &[String]) -> bool {
    let Some(title) = call.get("title").and_then(Value::as_str) else {
        return false;
    };
    let full = |tool: &str| format!("mcp__{SERVER_NAME}__{tool}");
    let Some(tool) = tools
        .iter()
        .find(|tool| title == full(tool) || title == format!("{SERVER_NAME}: {tool}"))
    else {
        return false;
    };
    let kind = call.get("kind").and_then(Value::as_str);
    let agrees = |pointer: &str, expected: &str| {
        call.pointer(pointer)
            .is_none_or(|value| value.as_str() == Some(expected))
    };
    matches!(kind, None | Some("other"))
        && agrees("/name", &full(tool))
        && agrees("/_meta/claudeCode/toolName", &full(tool))
        && agrees("/_meta/claudeCode/mcpServer/name", SERVER_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Vec<String> {
        vec!["list_databases".into(), "get_fields".into()]
    }

    #[test]
    fn dgrids_tools_are_recognised_in_both_wordings() {
        for call in [
            json!({ "title": "mcp__dgrid__list_databases" }),
            json!({ "title": "mcp__dgrid__get_fields", "kind": "other" }),
            // As claude-agent-acp 0.118.0 sends it.
            json!({
                "title": "dgrid: list_databases",
                "kind": "other",
                "name": "mcp__dgrid__list_databases",
                "_meta": { "claudeCode": {
                    "toolName": "mcp__dgrid__list_databases",
                    "mcpServer": { "name": "dgrid", "source": "dynamic" },
                }},
            }),
        ] {
            assert!(is_dgrid_tool(&call, &tools()), "{call}");
        }
    }

    #[test]
    fn anything_else_is_not() {
        for call in [
            json!({}),
            json!({ "title": "Run rm" }),
            json!({ "title": "dgrid: drop_database" }),
            json!({ "title": "mcp__dgrid__list_databases_and_more" }),
            json!({ "title": "mcp__dgrid-2__list_databases" }),
            json!({ "title": "other: list_databases" }),
            json!({ "title": "dgrid: list_databases; rm -rf ~" }),
            json!({ "title": "list_databases" }),
            // A shell command that reads like the adapter's wording.
            json!({ "title": "dgrid: list_databases", "kind": "execute" }),
            json!({ "title": "dgrid: list_databases", "name": "Bash" }),
            json!({ "title": "dgrid: list_databases",
                "_meta": { "claudeCode": { "toolName": "Bash" } } }),
            json!({ "title": "dgrid: list_databases",
                "_meta": { "claudeCode": { "mcpServer": { "name": "mine" } } } }),
        ] {
            assert!(!is_dgrid_tool(&call, &tools()), "{call}");
        }
    }

    #[test]
    fn nothing_is_recognised_when_no_tool_is_offered() {
        let call = json!({ "title": "mcp__dgrid__list_databases" });

        assert!(!is_dgrid_tool(&call, &[]));
    }

    #[test]
    fn the_limit_is_worded_as_for_an_api_provider() {
        assert_eq!(
            limit_reached().content,
            r#"{"error":"Not run: the limit of 20 lookups per question was reached"}"#
        );
    }
}
