//! The app's side of the metadata tools of a local agent: for one question, a Unix socket in a
//! folder only this user can open, next to the secret a caller has to present. DGrid's MCP
//! server ([`super::mcp`]) connects to it and forwards the agent's tool calls, one JSON object
//! per line. Dropping the [`Bridge`] closes every connection and removes the folder.
//!
//! Unix only: elsewhere [`Bridge::open`] fails, and the agent is offered no tools.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::ai_tools::ToolResult;

/// The name the MCP server is offered under. An agent names its tools after it.
pub const SERVER_NAME: &str = "dgrid";
/// The argument that starts DGrid as the MCP server, followed by the bridge's folder.
pub const MCP_ARGUMENT: &str = "--mcp-tools";

pub const SOCKET_FILE: &str = "socket";
pub const SECRET_FILE: &str = "secret";

/// The folders of the bridges open now, so quitting can remove them.
static OPEN: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn open_folders<T>(with: impl FnOnce(&mut HashSet<PathBuf>) -> T) -> T {
    let mut open = OPEN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    with(open.get_or_insert_with(HashSet::new))
}

/// Remove the socket and secret of every bridge still open. For the app's exit.
pub fn remove_all() {
    remove_folders(&open_folders(|open| {
        open.iter().cloned().collect::<Vec<_>>()
    }));
}

fn remove_folders(folders: &[PathBuf]) {
    for folder in folders {
        drop(std::fs::remove_dir_all(folder));
    }
}

/// One tool call waiting for its result.
pub struct Call {
    pub name: String,
    /// The arguments as JSON text, empty when the call had none.
    pub arguments: String,
    pub reply: oneshot::Sender<ToolResult>,
}

pub struct Bridge {
    folder: PathBuf,
    accept: tokio::task::JoinHandle<()>,
    started: Arc<AtomicBool>,
    pub calls: mpsc::UnboundedReceiver<Call>,
}

impl Bridge {
    /// Listen for the MCP server of one question. `definitions` are the tools in the API
    /// provider's format.
    #[cfg(unix)]
    pub fn open(definitions: &Value) -> std::io::Result<Self> {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

        let folder = new_folder_path(&std::env::temp_dir());
        std::fs::DirBuilder::new().mode(0o700).create(&folder)?;
        open_folders(|open| open.insert(folder.clone()));
        let listen = || {
            let secret = uuid::Uuid::new_v4().simple().to_string();
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(folder.join(SECRET_FILE))?
                .write_all(secret.as_bytes())?;
            let socket = folder.join(SOCKET_FILE);
            let listener = tokio::net::UnixListener::bind(&socket)?;
            std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
            Ok::<_, std::io::Error>((secret, listener))
        };
        let (secret, listener) = match listen() {
            Ok(listening) => listening,
            Err(error) => {
                remove(&folder);
                return Err(error);
            }
        };

        let started = Arc::new(AtomicBool::new(false));
        let (tx, calls) = mpsc::unbounded_channel();
        let hello = json!({ "tools": mcp_tools(definitions) });
        let accept = tokio::spawn(accept(listener, secret, hello, started.clone(), tx));
        Ok(Self {
            folder,
            accept,
            started,
            calls,
        })
    }

    #[cfg(not(unix))]
    pub fn open(_definitions: &Value) -> std::io::Result<Self> {
        Err(std::io::ErrorKind::Unsupported.into())
    }

    /// The `mcpServers` entry of `session/new` that reaches this bridge through `program`.
    pub fn mcp_server(&self, program: &Path) -> Value {
        json!({
            "name": SERVER_NAME,
            "command": program.to_string_lossy(),
            "args": [MCP_ARGUMENT, self.folder.to_string_lossy()],
            "env": [],
        })
    }

    /// Stop listening, end the connections and remove the folder.
    pub fn close(&mut self) {
        // Ends the connections too: the accept task owns them.
        self.accept.abort();
        remove(&self.folder);
    }

    /// Whether the MCP server has connected with the secret.
    pub fn started(&self) -> bool {
        self.started.load(Ordering::SeqCst)
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.close();
    }
}

fn remove(folder: &Path) {
    remove_folders(&[folder.to_path_buf()]);
    open_folders(|open| open.remove(folder));
}

/// A socket's path is limited to about 100 bytes, so the name is short and a long temporary
/// folder is passed over.
#[cfg(unix)]
fn new_folder_path(temp: &Path) -> PathBuf {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let name = format!("dgrid-mcp-{}", &id[..16]);
    let path = temp.join(&name);
    if path.join(SOCKET_FILE).as_os_str().len() < 100 {
        path
    } else {
        Path::new("/tmp").join(name)
    }
}

/// The tool list as MCP words it.
fn mcp_tools(definitions: &Value) -> Vec<Value> {
    definitions
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|definition| definition.get("function"))
        .map(|function| {
            json!({
                "name": function["name"],
                "description": function["description"],
                "inputSchema": function["parameters"],
            })
        })
        .collect()
}

#[cfg(unix)]
async fn accept(
    listener: tokio::net::UnixListener,
    secret: String,
    hello: Value,
    started: Arc<AtomicBool>,
    calls: mpsc::UnboundedSender<Call>,
) {
    let mut connections = tokio::task::JoinSet::new();
    while let Ok((stream, _)) = listener.accept().await {
        connections.spawn(serve(
            stream,
            secret.clone(),
            hello.clone(),
            started.clone(),
            calls.clone(),
        ));
    }
}

/// One connection: the secret first, answered with the tool list, then calls and their results.
#[cfg(unix)]
async fn serve(
    stream: tokio::net::UnixStream,
    secret: String,
    hello: Value,
    started: Arc<AtomicBool>,
    calls: mpsc::UnboundedSender<Call>,
) {
    use futures_util::stream::{FuturesUnordered, StreamExt};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let parse = |line: &str| serde_json::from_str::<Value>(line).ok();

    let Ok(Some(first)) = lines.next_line().await else {
        return;
    };
    if parse(&first).and_then(|m| Some(m.get("secret")?.as_str()? == secret)) != Some(true) {
        return;
    }
    started.store(true, Ordering::SeqCst);
    if write
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .is_err()
    {
        return;
    }

    let mut waiting = FuturesUnordered::new();
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Ok(Some(line)) = line else { return };
                let Some(message) = parse(&line) else { return };
                let (reply, result) = oneshot::channel();
                let call = Call {
                    name: message["name"].as_str().unwrap_or_default().to_string(),
                    arguments: message["arguments"].as_str().unwrap_or_default().to_string(),
                    reply,
                };
                if calls.send(call).is_err() {
                    return;
                }
                let id = message["id"].clone();
                waiting.push(async move { (id, result.await) });
            }
            Some((id, result)) = waiting.next() => {
                let result = result.unwrap_or_else(|_| ToolResult {
                    ok: false,
                    content: json!({ "error": "The question has ended" }).to_string(),
                });
                let line = json!({ "id": id, "content": result.content, "isError": !result.ok });
                if write.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    return;
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    fn definitions() -> Value {
        json!([{ "type": "function", "function": {
            "name": "list_databases",
            "description": "List them.",
            "parameters": { "type": "object" },
        }}])
    }

    fn secret(bridge: &Bridge) -> String {
        std::fs::read_to_string(bridge.folder.join(SECRET_FILE)).unwrap()
    }

    /// Present `secret` and return the first line of the answer, or None when the bridge hangs up.
    async fn hello(bridge: &Bridge, secret: &str) -> (Option<String>, UnixStream) {
        let mut stream = UnixStream::connect(bridge.folder.join(SOCKET_FILE))
            .await
            .unwrap();
        let line = format!("{}\n", json!({ "secret": secret }));
        stream.write_all(line.as_bytes()).await.unwrap();
        let mut reader = BufReader::new(stream);
        let mut answer = String::new();
        let read = reader.read_line(&mut answer).await.unwrap_or(0);
        ((read > 0).then_some(answer), reader.into_inner())
    }

    #[tokio::test]
    async fn only_this_user_can_open_the_folder_socket_and_secret() {
        let bridge = Bridge::open(&definitions()).unwrap();

        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&bridge.folder), 0o700);
        assert_eq!(mode(&bridge.folder.join(SOCKET_FILE)), 0o600);
        assert_eq!(mode(&bridge.folder.join(SECRET_FILE)), 0o600);
    }

    #[tokio::test]
    async fn the_secret_is_not_part_of_what_the_agent_is_told() {
        let bridge = Bridge::open(&definitions()).unwrap();

        let entry = bridge.mcp_server(Path::new("/app/dgrid")).to_string();

        assert!(!entry.contains(&secret(&bridge)), "{entry}");
    }

    #[tokio::test]
    async fn the_secret_gets_the_tool_list() {
        let bridge = Bridge::open(&definitions()).unwrap();
        assert!(!bridge.started());

        let (answer, _stream) = hello(&bridge, &secret(&bridge)).await;

        let answer: Value = serde_json::from_str(&answer.unwrap()).unwrap();
        assert_eq!(answer["tools"][0]["name"], "list_databases");
        assert_eq!(answer["tools"][0]["inputSchema"]["type"], "object");
        assert!(bridge.started());
    }

    #[tokio::test]
    async fn a_wrong_secret_is_hung_up_on_and_its_call_is_not_run() {
        let mut bridge = Bridge::open(&definitions()).unwrap();

        let (answer, mut stream) = hello(&bridge, "wrong").await;
        drop(
            stream
                .write_all(b"{\"id\":1,\"name\":\"list_databases\"}\n")
                .await,
        );

        assert_eq!(answer, None);
        assert!(!bridge.started());
        assert!(bridge.calls.try_recv().is_err());
    }

    #[tokio::test]
    async fn dropping_the_bridge_removes_the_folder_and_closes_connections() {
        let bridge = Bridge::open(&definitions()).unwrap();
        let folder = bridge.folder.clone();
        let (_, stream) = hello(&bridge, &secret(&bridge)).await;

        drop(bridge);

        assert!(!folder.exists());
        let mut rest = String::new();
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            BufReader::new(stream).read_line(&mut rest),
        )
        .await
        .expect("the connection stayed open");
        assert_eq!(read.unwrap_or(0), 0);
    }

    #[test]
    fn a_temporary_folder_too_long_for_a_socket_is_passed_over() {
        let short = Path::new("/var/tmp");
        assert!(new_folder_path(short).starts_with(short));

        let long = PathBuf::from(format!("/{}", "x".repeat(100)));
        assert!(new_folder_path(&long).starts_with("/tmp"));
    }

    #[tokio::test]
    async fn quitting_removes_what_an_open_bridge_left_on_disk() {
        let bridge = Bridge::open(&definitions()).unwrap();

        // What `remove_all` removes is what is registered. It is not called here: it would
        // remove the folders other tests are using.
        assert!(open_folders(|open| open.contains(&bridge.folder)));
        remove_folders(std::slice::from_ref(&bridge.folder));

        assert!(!bridge.folder.exists());
    }
}
