//! DGrid as a stdio MCP server, the program a local agent starts to reach the metadata tools.
//! It runs no lookup itself and opens no window: it forwards each call over the question's
//! socket (see [`super::bridge`]) to the running app, and ends when the agent closes its input
//! or the app closes the socket.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::bridge::{SECRET_FILE, SERVER_NAME, SOCKET_FILE};

const DEFAULT_PROTOCOL: &str = "2025-06-18";
/// JSON-RPC: the method does not exist.
const METHOD_NOT_FOUND: i64 = -32601;

/// Serve MCP on stdin and stdout for the bridge in `folder`; returns the exit code.
pub fn serve(folder: &Path) -> i32 {
    match run(folder) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("dgrid: {error}");
            1
        }
    }
}

fn run(folder: &Path) -> std::io::Result<()> {
    let secret = std::fs::read_to_string(folder.join(SECRET_FILE))?;
    let mut app = UnixStream::connect(folder.join(SOCKET_FILE))?;
    writeln!(app, "{}", json!({ "secret": secret }))?;
    let mut from_app = BufReader::new(app.try_clone()?).lines();
    let hello: Value = match from_app.next() {
        Some(line) => serde_json::from_str(&line?)?,
        None => return Err(std::io::Error::other("the app refused the connection")),
    };
    let tools = hello["tools"].clone();

    let output = Arc::new(Mutex::new(std::io::stdout()));
    let results = output.clone();
    std::thread::spawn(move || {
        for line in from_app.map_while(Result::ok) {
            let Ok(result) = serde_json::from_str::<Value>(&line) else {
                break;
            };
            send(
                &results,
                &json!({ "jsonrpc": "2.0", "id": result["id"], "result": {
                    "content": [{ "type": "text", "text": result["content"] }],
                    "isError": result["isError"],
                }}),
            );
        }
        // The question has ended, or the app has.
        std::process::exit(0);
    });

    for line in std::io::stdin().lock().lines() {
        let Ok(message) = serde_json::from_str::<Value>(&line?) else {
            continue;
        };
        // Notifications and responses need no answer.
        let (Some(method), Some(id)) = (message["method"].as_str(), message.get("id")) else {
            continue;
        };
        let result = match method {
            "initialize" => json!({
                "protocolVersion": message["params"]["protocolVersion"]
                    .as_str()
                    .unwrap_or(DEFAULT_PROTOCOL),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
            }),
            "ping" => json!({}),
            "tools/list" => json!({ "tools": tools }),
            "tools/call" => {
                let arguments = match &message["params"]["arguments"] {
                    Value::Null => String::new(),
                    other => other.to_string(),
                };
                let name = &message["params"]["name"];
                writeln!(
                    app,
                    "{}",
                    json!({ "id": id, "name": name, "arguments": arguments })
                )?;
                continue;
            }
            _ => {
                send(
                    &output,
                    &json!({ "jsonrpc": "2.0", "id": id, "error": {
                        "code": METHOD_NOT_FOUND,
                        "message": "Method not found",
                    }}),
                );
                continue;
            }
        };
        send(
            &output,
            &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        );
    }
    Ok(())
}

/// A closed output means the agent is gone, and the input ends with it.
fn send(output: &Mutex<std::io::Stdout>, message: &Value) {
    let mut output = output
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    drop(writeln!(output, "{message}").and_then(|()| output.flush()));
}
