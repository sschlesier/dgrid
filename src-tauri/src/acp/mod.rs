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
