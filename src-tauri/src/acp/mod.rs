//! Chat with a local agent over the Agent Client Protocol instead of an API provider.

pub mod bridge;
pub mod client;
pub mod discover;
pub mod lookups;
#[cfg(unix)]
pub mod mcp;
pub mod process;

/// End every agent still running and remove what their tools left on disk. For the app's exit.
pub fn kill_all() {
    process::kill_all();
    bridge::remove_all();
}

#[cfg(all(test, unix))]
mod tests {
    use super::bridge::Bridge;
    use std::path::Path;

    const OWN_PROCESS: &str = "DGRID_TEST_QUIT";

    /// What runs on quit ends every agent, so it gets a test process of its own.
    #[test]
    fn quitting_removes_every_open_bridge() {
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "acp::tests::quit_with_a_bridge_open",
                "--ignored",
            ])
            .env(OWN_PROCESS, "1")
            .output()
            .unwrap();

        let printed = String::from_utf8_lossy(&run.stdout);
        assert!(run.status.success(), "{printed}");
        assert!(printed.contains("1 passed"), "{printed}");
    }

    #[tokio::test]
    #[ignore = "started by quitting_removes_every_open_bridge"]
    async fn quit_with_a_bridge_open() {
        if std::env::var_os(OWN_PROCESS).is_none() {
            return;
        }
        let bridge = Bridge::open(&serde_json::json!([])).unwrap();
        let entry = bridge.mcp_server(Path::new("dgrid"));
        let folder = Path::new(entry["args"][1].as_str().unwrap());
        assert!(folder.exists());

        super::kill_all();

        assert!(!folder.exists());
    }
}
