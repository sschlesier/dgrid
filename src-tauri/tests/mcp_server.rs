//! The DGrid binary started as the MCP server of a local agent. Having this test makes
//! `cargo test` build the binary, which the agent tests in the library start too.

#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

fn line(reader: &mut impl BufRead) -> Value {
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap_or_else(|e| panic!("{e}: {line:?}"))
}

/// Without a display or a running app: the server answers, forwards a call and ends.
#[test]
fn the_server_answers_without_opening_the_app() {
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("secret"), "s3cret").unwrap();
    let listener = UnixListener::bind(folder.path().join("socket")).unwrap();
    let mut server = Command::new(env!("CARGO_BIN_EXE_dgrid"))
        .arg("--mcp-tools")
        .arg(folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = server.stdin.take().unwrap();
    let mut output = BufReader::new(server.stdout.take().unwrap());

    let (mut app, _) = listener.accept().unwrap();
    let mut from_server = BufReader::new(app.try_clone().unwrap());
    assert_eq!(line(&mut from_server), json!({ "secret": "s3cret" }));
    writeln!(
        app,
        "{}",
        json!({ "tools": [{ "name": "list_databases" }] })
    )
    .unwrap();

    let mut ask = |request: Value| writeln!(input, "{request}").unwrap();
    ask(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-03-26" } }));
    assert_eq!(line(&mut output)["result"]["protocolVersion"], "2025-03-26");
    ask(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    ask(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }));
    assert_eq!(
        line(&mut output)["result"]["tools"][0]["name"],
        "list_databases"
    );
    ask(json!({ "jsonrpc": "2.0", "id": "p", "method": "ping" }));
    assert_eq!(
        line(&mut output),
        json!({ "jsonrpc": "2.0", "id": "p", "result": {} })
    );
    ask(json!({ "jsonrpc": "2.0", "id": 3, "method": "resources/list" }));
    assert_eq!(line(&mut output)["error"]["code"], -32601);
    ask(json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "list_databases", "arguments": {} } }));
    assert_eq!(
        line(&mut from_server),
        json!({ "id": 4, "name": "list_databases", "arguments": "{}" })
    );
    writeln!(
        app,
        "{}",
        json!({ "id": 4, "content": "[]", "isError": false })
    )
    .unwrap();
    assert_eq!(line(&mut output)["result"]["content"][0]["text"], "[]");

    // The app closing the socket ends the server, with its input still open.
    // A call without arguments is forwarded with none.
    ask(json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call",
        "params": { "name": "list_databases" } }));
    assert_eq!(
        line(&mut from_server),
        json!({ "id": 5, "name": "list_databases", "arguments": "" })
    );

    drop((app, from_server));
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = server.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the server did not end");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(status.success());
}

#[test]
fn without_its_question_the_server_ends_instead_of_opening_the_app() {
    let status = Command::new(env!("CARGO_BIN_EXE_dgrid"))
        .args(["--mcp-tools", "/no/such/folder"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();

    assert_eq!(status.code(), Some(1));
}
