//! A real, throwaway MongoDB shared by the tests of one `cargo test` process. It is started on
//! first use through `scripts/test-mongod.mjs` (so `pnpm install` must have run) and stops
//! when the test process exits. Tests share the server, so each uses its own database names.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;

struct Server {
    uri: String,
    /// Holding the child keeps its stdin open.
    _child: Child,
}

static SERVER: OnceLock<Server> = OnceLock::new();

fn start() -> Server {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../scripts/test-mongod.mjs");
    let mut child = Command::new("node")
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("could not run node to start the test MongoDB");
    let mut output = BufReader::new(child.stdout.take().expect("piped stdout"));
    // Download progress can come before the URI.
    let uri = (&mut output)
        .lines()
        .map(|line| line.expect("could not read the test MongoDB URI"))
        .find(|line| line.starts_with("mongodb://"))
        .expect("the test MongoDB did not start (run `pnpm install`)");
    // Node fails on a closed pipe, so later output is read and dropped.
    std::thread::spawn(move || std::io::copy(&mut output, &mut std::io::sink()));
    Server { uri, _child: child }
}

/// The shared server's URI, starting the server on first use.
pub fn uri() -> String {
    SERVER.get_or_init(start).uri.clone()
}

/// A client for the shared server. Each caller gets its own, tied to its own async runtime.
pub async fn client() -> mongodb::Client {
    mongodb::Client::with_uri_str(uri())
        .await
        .expect("could not connect to the test MongoDB")
}

#[cfg(test)]
mod tests {
    use mongodb::bson::{doc, Document};

    #[tokio::test]
    async fn a_document_can_be_written_and_read_back() {
        let collection = super::client()
            .await
            .database("harness_check")
            .collection::<Document>("things");

        collection.insert_one(doc! { "n": 1 }).await.unwrap();

        assert_eq!(collection.count_documents(doc! {}).await.unwrap(), 1);
    }
}
