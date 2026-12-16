//! An agent as a child process.
//!
//! Agents start helpers of their own (a Node adapter starts the CLI it wraps), so stopping only
//! the program we started would leave those running. The agent therefore gets a process group
//! of its own on Unix (on Windows `taskkill /T` walks its tree), and [`AgentProcess::shutdown`]
//! ends the whole group: stdin closes first (an ACP agent ends at end of input), then the group
//! is asked to stop, then killed. Processes are addressed by the id of the one we started,
//! never by name.

use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;

use super::discover;

/// Lines of the agent's stderr kept to explain a failed start.
const STDERR_LINES: usize = 20;
/// How long an agent gets to end by itself once its input is closed, and then once asked to stop.
const GRACE: Duration = Duration::from_millis(1200);

/// Groups of the agents running now, so quitting can end them.
static LIVE: Mutex<Option<HashSet<u32>>> = Mutex::new(None);

fn live(change: impl FnOnce(&mut HashSet<u32>)) {
    let mut live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(live.get_or_insert_with(HashSet::new));
}

/// End every agent still running, and what they started. For the app's exit.
pub fn kill_all() {
    let all: Vec<u32> = {
        let live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        live.iter().flatten().copied().collect()
    };
    kill_groups(&all);
}

fn kill_groups(pids: &[u32]) {
    for pid in pids {
        signal_group(*pid, true);
    }
}

pub enum FromAgent {
    Message(Value),
    /// stdout closed: the agent ended.
    Exited,
}

pub struct AgentProcess {
    child: Child,
    pid: u32,
    stdin: Option<ChildStdin>,
    pub from_agent: mpsc::UnboundedReceiver<FromAgent>,
    stderr: Arc<Mutex<VecDeque<String>>>,
}

impl AgentProcess {
    pub fn spawn(program: &Path, args: &[String], cwd: &Path) -> Result<Self, String> {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .current_dir(cwd)
            .env("PATH", discover::path_for_children())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Could not start {}: {e}", program.display()))?;
        let pid = child.id().ok_or("The agent ended as it started")?;
        live(|live| {
            live.insert(pid);
        });
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("The agent has no stdout")?;
        let stderr_pipe = child.stderr.take().ok_or("The agent has no stderr")?;

        let (tx, from_agent) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                // Anything that is not a JSON object is not protocol traffic.
                if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(&line) {
                    if tx.send(FromAgent::Message(value)).is_err() {
                        return;
                    }
                }
            }
            drop(tx.send(FromAgent::Exited));
        });

        let stderr = Arc::new(Mutex::new(VecDeque::new()));
        let kept = stderr.clone();
        tokio::spawn(async move {
            // Keeps reading to the end: a closed pipe would break an agent that logs a lot.
            let mut lines = BufReader::new(stderr_pipe).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut kept = kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if kept.len() == STDERR_LINES {
                    kept.pop_front();
                }
                kept.push_back(line);
            }
        });

        Ok(Self {
            child,
            pid,
            stdin,
            from_agent,
            stderr,
        })
    }

    /// Send one JSON message as a line. False when the agent can no longer be written to.
    pub async fn send(&mut self, message: &Value) -> bool {
        let Some(stdin) = self.stdin.as_mut() else {
            return false;
        };
        let mut line = message.to_string();
        line.push('\n');
        stdin.write_all(line.as_bytes()).await.is_ok() && stdin.flush().await.is_ok()
    }

    /// What the agent last wrote to stderr.
    pub fn stderr_tail(&self) -> String {
        let kept = self
            .stderr
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        kept.iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// End the agent and everything it started, and wait until they are gone.
    pub async fn shutdown(mut self) {
        self.stdin = None;
        if tokio::time::timeout(GRACE, self.child.wait())
            .await
            .is_err()
        {
            signal_group(self.pid, false);
            if tokio::time::timeout(GRACE, self.child.wait())
                .await
                .is_err()
            {
                signal_group(self.pid, true);
                drop(self.child.wait().await);
            }
        }
        // The agent may have left helpers behind after it ended itself.
        signal_group(self.pid, true);
        live(|live| {
            live.remove(&self.pid);
        });
    }
}

impl Drop for AgentProcess {
    /// A process dropped without `shutdown` (a panic, a cancelled task) is still ended.
    fn drop(&mut self) {
        let known = LIVE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_mut()
            .is_some_and(|live| live.remove(&self.pid));
        if known {
            signal_group(self.pid, true);
        }
    }
}

/// Signal the agent's whole process group: asked to stop, or killed. The group's id is the
/// agent's own process id, as it was started with `process_group(0)`.
#[cfg(unix)]
pub(super) fn signal_group(pgid: u32, kill: bool) {
    if pgid <= 1 {
        return;
    }
    let Ok(pgid) = i32::try_from(pgid) else {
        return;
    };
    let signal = if kill { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: killpg only sends a signal to the group; it reads no memory of ours.
    unsafe {
        libc::killpg(pgid, signal);
    }
}

/// Windows: end the agent and every process it started.
#[cfg(windows)]
pub(super) fn signal_group(pid: u32, kill: bool) {
    if !kill {
        return;
    }
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    drop(cmd.status());
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_registered_agent_and_what_it_started_are_ended_together() {
        let dir = tempfile::tempdir().unwrap();
        let pids = dir.path().join("pids");
        // A shell that starts a helper and then waits, as an agent wrapper would.
        let script = format!("sleep 600 & echo $! > {}; wait", pids.display());
        let mut agent =
            AgentProcess::spawn(Path::new("/bin/sh"), &["-c".into(), script], dir.path()).unwrap();
        for _ in 0..100 {
            if std::fs::read_to_string(&pids).is_ok_and(|p| !p.trim().is_empty()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let helper: i32 = std::fs::read_to_string(&pids)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let gone = |pid: i32| {
            for _ in 0..100 {
                // SAFETY: signal 0 only checks that the process exists.
                if unsafe { libc::kill(pid, 0) } != 0 {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            false
        };

        // What `kill_all` ends is what is registered. It is not called here: it would end the
        // agents other tests are running.
        let registered = LIVE
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|live| live.contains(&agent.pid));
        assert!(registered, "a running agent is not registered for quit");
        kill_groups(&[agent.pid]);

        assert!(gone(helper), "the helper is still running");
        // Reaping the agent is what makes a killed process disappear.
        let mut ended = false;
        for _ in 0..100 {
            if agent.child.try_wait().unwrap().is_some() {
                ended = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(ended, "the agent is still running");
    }
}
