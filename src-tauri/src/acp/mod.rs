//! Chat with a local agent over the Agent Client Protocol instead of an API provider.

pub mod client;
pub mod discover;
pub mod process;

pub use process::kill_all;
