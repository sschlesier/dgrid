//! Finding the agents installed on this computer. Looking only checks that the program exists
//! and asks it for its version: no session and no login is started.

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::error::DgridError;

/// How long a program gets to print its version.
const PROBE_LIMIT: Duration = Duration::from_secs(3);

/// An agent DGrid knows how to start. Adding another is a new entry here.
pub struct Known {
    pub id: &'static str,
    pub name: &'static str,
    /// Program names to look for, in order.
    pub programs: &'static [&'static str],
    pub args: &'static [&'static str],
    pub install: &'static str,
    /// Commands the user runs in a terminal to sign in to the agent.
    pub login: &'static [&'static str],
}

pub const KNOWN: &[Known] = &[Known {
    id: "claude",
    name: "Claude Code",
    programs: &["claude-agent-acp", "claude-code-acp"],
    args: &[],
    install: "npm install -g @agentclientprotocol/claude-agent-acp",
    login: &["claude auth login"],
}];

pub fn known(id: &str) -> Option<&'static Known> {
    KNOWN.iter().find(|k| k.id == id)
}

/// An agent as settings show it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    pub install_command: String,
    pub login_commands: Vec<String>,
}

fn home_dir(var: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

/// PATH, then the usual places npm, Homebrew, nvm, Volta and bun put commands: a desktop
/// app's PATH lacks them.
pub fn search_dirs() -> Vec<PathBuf> {
    search_dirs_in(&|name| std::env::var_os(name), cfg!(windows))
}

fn search_dirs_in(var: &dyn Fn(&str) -> Option<OsString>, windows: bool) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = var("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(prefix) = var("NPM_CONFIG_PREFIX").map(PathBuf::from) {
        dirs.push(if windows { prefix } else { prefix.join("bin") });
    }
    if let Some(home) = home_dir(var) {
        for d in [
            ".local/bin",
            ".npm-global/bin",
            ".npm-packages/bin",
            ".volta/bin",
            ".bun/bin",
            "bin",
        ] {
            dirs.push(home.join(d));
        }
        if let Ok(versions) = std::fs::read_dir(home.join(".nvm/versions/node")) {
            let mut bins: Vec<PathBuf> = versions.flatten().map(|v| v.path().join("bin")).collect();
            // Newest first by number (v22 before v8).
            bins.sort_by_key(|p| std::cmp::Reverse(node_version(p)));
            dirs.extend(bins.into_iter().take(64));
        }
    }
    if windows {
        if let Some(appdata) = var("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
        for program_files in ["ProgramFiles", "ProgramFiles(x86)"] {
            dirs.extend(var(program_files).map(|d| PathBuf::from(d).join("nodejs")));
        }
    } else {
        for d in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            "/usr/bin",
        ] {
            dirs.push(PathBuf::from(d));
        }
    }
    let mut seen = HashSet::new();
    dirs.retain(|d| d.is_absolute() && seen.insert(d.clone()));
    dirs
}

/// `…/v22.14.0/bin` as (22, 14, 0); zeros when the folder is not a version.
fn node_version(bin: &Path) -> (u64, u64, u64) {
    let name = bin
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let mut parts = name
        .trim_start_matches('v')
        .split('.')
        .map(|n| n.parse().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// The PATH an agent starts with: a script that starts with `#!/usr/bin/env node` needs `node`
/// found even when the app's own PATH lacks it.
pub fn path_for_children() -> OsString {
    std::env::join_paths(search_dirs())
        .unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn names_for(program: &str, windows: bool) -> Vec<String> {
    if windows {
        [".exe", ".cmd", ".bat"]
            .iter()
            .map(|e| format!("{program}{e}"))
            .collect()
    } else {
        vec![program.to_string()]
    }
}

/// The first `program` in `dirs`.
pub fn find_in(program: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    let names = names_for(program, cfg!(windows));
    dirs.iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

/// Ask `program --version`; it is stopped after the limit. None when it printed nothing.
async fn probe_version(program: &Path, limit: Duration) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.arg("--version")
        .env("PATH", path_for_children())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd.spawn().ok()?;
    let pid = child.id();
    let mut stdout = child.stdout.take()?;
    let read = async {
        let mut bytes = Vec::new();
        drop((&mut stdout).take(64 * 1024).read_to_end(&mut bytes).await);
        drop(child.wait().await);
        bytes
    };
    let Ok(bytes) = tokio::time::timeout(limit, read).await else {
        // Whatever the program started goes with it.
        if let Some(pid) = pid {
            super::process::signal_group(pid, true);
        }
        return None;
    };
    let text = String::from_utf8_lossy(&bytes);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(version_of(line))
}

/// The version number in a `--version` line (`2.1.295 (Claude Code)`, `pkg 2.2.2`), else the
/// line itself, cut short.
fn version_of(line: &str) -> String {
    let word = line
        .split_whitespace()
        .find(|w| {
            w.trim_start_matches('v')
                .starts_with(|c: char| c.is_ascii_digit())
        })
        .unwrap_or(line);
    word.chars().take(40).collect()
}

/// Every known agent, found or not.
pub async fn list_agents() -> Vec<AgentInfo> {
    list_agents_in(&search_dirs(), PROBE_LIMIT).await
}

pub async fn list_agents_in(dirs: &[PathBuf], limit: Duration) -> Vec<AgentInfo> {
    let mut agents = Vec::new();
    for k in KNOWN {
        let path = k.programs.iter().find_map(|p| find_in(p, dirs));
        let version = match &path {
            Some(path) => probe_version(path, limit).await,
            None => None,
        };
        agents.push(AgentInfo {
            id: k.id.to_string(),
            name: k.name.to_string(),
            installed: path.is_some(),
            version,
            path: path.map(|p| p.to_string_lossy().into_owned()),
            install_command: k.install.to_string(),
            login_commands: k.login.iter().map(|c| c.to_string()).collect(),
        });
    }
    agents
}

/// What to start: a program and its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// The name shown in messages.
    pub label: String,
    pub login_commands: Vec<String>,
}

impl AgentCommand {
    /// The agent is Claude Code's ACP adapter, as its command says.
    pub fn is_claude_adapter(&self) -> bool {
        std::iter::once(self.program.to_string_lossy().into_owned())
            .chain(self.args.iter().cloned())
            .any(|arg| {
                let name = arg.rsplit(['/', '\\']).next().unwrap_or(&arg);
                name.starts_with("claude-agent-acp") || name.starts_with("claude-code-acp")
            })
    }
}

/// Split a command line into words. Single and double quotes group words and a backslash
/// escapes the next character inside double quotes and outside quotes; nothing else is
/// interpreted, and no shell is involved.
pub fn split_command(line: &str) -> Result<Vec<String>, DgridError> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some('"'), '\\') | (None, '\\') if !cfg!(windows) => {
                if let Some(next) = chars.next() {
                    word.push(next);
                }
            }
            (Some(_), c) => word.push(c),
            (None, '"' | '\'') => {
                quote = Some(c);
                started = true;
            }
            (None, c) if c.is_whitespace() => {
                if started || !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            (None, c) => word.push(c),
        }
    }
    if quote.is_some() {
        return Err(DgridError::Validation(
            "The agent command has an unclosed quote".into(),
        ));
    }
    if started || !word.is_empty() {
        words.push(word);
    }
    Ok(words)
}

/// The command for a custom agent line: a program and its arguments, started directly.
pub fn custom_command(line: &str, dirs: &[PathBuf]) -> Result<AgentCommand, DgridError> {
    let mut words = split_command(line)?.into_iter();
    let program = words
        .next()
        .ok_or_else(|| DgridError::Validation("Enter the agent command".into()))?;
    let args: Vec<String> = words.collect();
    let program_path = if program.contains(['/', '\\']) {
        PathBuf::from(&program)
    } else {
        find_in(&program, dirs).ok_or_else(|| {
            DgridError::Validation(format!("The agent program '{program}' was not found"))
        })?
    };
    if !program_path.is_file() {
        return Err(DgridError::Validation(format!(
            "The agent program '{program}' was not found"
        )));
    }
    Ok(AgentCommand {
        program: program_path,
        args,
        label: program,
        login_commands: Vec::new(),
    })
}

/// The command for a known agent, or why it cannot be started.
pub fn known_command(id: &str, dirs: &[PathBuf]) -> Result<AgentCommand, DgridError> {
    let k = known(id).ok_or_else(|| DgridError::Validation(format!("Unknown agent '{id}'")))?;
    let program = k
        .programs
        .iter()
        .find_map(|p| find_in(p, dirs))
        .ok_or_else(|| {
            DgridError::Validation(format!(
                "{} is not installed. Install it with: {}",
                k.name, k.install
            ))
        })?;
    Ok(AgentCommand {
        program,
        args: k.args.iter().map(|a| a.to_string()).collect(),
        label: k.name.to_string(),
        login_commands: k.login.iter().map(|c| c.to_string()).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn fake_program(dir: &Path, name: &str, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn env<'a>(vars: &'a [(&'a str, String)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            vars.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| OsString::from(v))
        }
    }

    #[test]
    fn the_usual_install_folders_are_searched_after_path() {
        let home = tempfile::tempdir().unwrap();
        for v in ["v20.1.0", "v22.14.0"] {
            std::fs::create_dir_all(home.path().join(".nvm/versions/node").join(v).join("bin"))
                .unwrap();
        }
        let vars = [
            ("PATH", "/usr/bin:/custom/bin".to_string()),
            ("HOME", home.path().to_string_lossy().into_owned()),
            ("NPM_CONFIG_PREFIX", "/npm-prefix".to_string()),
        ];

        let dirs = search_dirs_in(&env(&vars), false);

        let home = home.path();
        assert_eq!(dirs[0], Path::new("/usr/bin"));
        assert_eq!(dirs[1], Path::new("/custom/bin"));
        for expected in [
            Path::new("/npm-prefix/bin").to_path_buf(),
            home.join(".local/bin"),
            home.join(".volta/bin"),
            home.join(".bun/bin"),
            Path::new("/opt/homebrew/bin").to_path_buf(),
        ] {
            assert!(
                dirs.contains(&expected),
                "{expected:?} missing from {dirs:?}"
            );
        }
        let newest = dirs
            .iter()
            .position(|d| d.ends_with("v22.14.0/bin"))
            .expect("nvm 22 searched");
        let oldest = dirs
            .iter()
            .position(|d| d.ends_with("v20.1.0/bin"))
            .expect("nvm 20 searched");
        assert!(newest < oldest);
    }

    #[test]
    fn a_path_entry_listed_twice_is_searched_once() {
        let vars = [("PATH", "/usr/bin:/usr/bin".to_string())];
        let dirs = search_dirs_in(&env(&vars), false);
        assert_eq!(
            dirs.iter().filter(|d| *d == Path::new("/usr/bin")).count(),
            1
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_installed_agent_is_listed_with_its_version() {
        let dir = tempfile::tempdir().unwrap();
        fake_program(
            dir.path(),
            "claude-agent-acp",
            "echo '@scope/claude-agent-acp 0.9.1'",
        );

        let agents = list_agents_in(&[dir.path().to_path_buf()], Duration::from_secs(5)).await;

        let claude = agents.iter().find(|a| a.id == "claude").unwrap();
        assert!(claude.installed);
        assert_eq!(claude.version.as_deref(), Some("0.9.1"));
        assert!(claude
            .path
            .as_deref()
            .unwrap()
            .ends_with("claude-agent-acp"));
    }

    #[tokio::test]
    async fn a_missing_agent_is_listed_with_its_install_command() {
        let dir = tempfile::tempdir().unwrap();

        let agents = list_agents_in(&[dir.path().to_path_buf()], Duration::from_secs(1)).await;

        let claude = agents.iter().find(|a| a.id == "claude").unwrap();
        assert!(!claude.installed);
        assert_eq!(
            claude.install_command,
            "npm install -g @agentclientprotocol/claude-agent-acp"
        );
        assert_eq!(claude.version, None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn looking_runs_the_program_only_to_print_its_version() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("calls");
        fake_program(
            dir.path(),
            "claude-agent-acp",
            &format!("echo \"$@\" >> {}\necho 1.0.0", log.display()),
        );

        list_agents_in(&[dir.path().to_path_buf()], Duration::from_secs(5)).await;

        assert_eq!(std::fs::read_to_string(log).unwrap(), "--version\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_that_never_prints_is_stopped_and_listed_without_a_version() {
        let dir = tempfile::tempdir().unwrap();
        fake_program(dir.path(), "claude-agent-acp", "sleep 30");

        let started = std::time::Instant::now();
        let agents = list_agents_in(&[dir.path().to_path_buf()], Duration::from_millis(300)).await;

        assert!(started.elapsed() < Duration::from_secs(10));
        let claude = agents.iter().find(|a| a.id == "claude").unwrap();
        assert!(claude.installed);
        assert_eq!(claude.version, None);
    }

    #[test]
    fn a_command_splits_into_words_without_a_shell() {
        assert_eq!(
            split_command(r#"node "/my agents/a.mjs" --mode 'two words' $HOME ; ls"#).unwrap(),
            [
                "node",
                "/my agents/a.mjs",
                "--mode",
                "two words",
                "$HOME",
                ";",
                "ls"
            ]
        );
        assert!(split_command("node 'oops").is_err());
        assert!(split_command("   ").unwrap().is_empty());
    }

    #[test]
    fn an_empty_custom_command_is_rejected() {
        assert!(matches!(
            custom_command("  ", &[]),
            Err(DgridError::Validation(_))
        ));
    }

    #[test]
    fn a_custom_program_that_does_not_exist_is_rejected() {
        let err = custom_command("no-such-agent-xyz --acp", &[]).unwrap_err();
        assert!(err.to_string().contains("no-such-agent-xyz"));
    }

    #[test]
    fn a_missing_known_agent_says_how_to_install_it() {
        let err = known_command("claude", &[]).unwrap_err();
        assert!(err.to_string().contains("npm install -g"));
    }

    #[test]
    fn the_claude_adapter_is_recognised_by_its_command() {
        let command = |program: &str, args: &[&str]| AgentCommand {
            program: PathBuf::from(program),
            args: args.iter().map(|a| a.to_string()).collect(),
            label: String::new(),
            login_commands: Vec::new(),
        };
        assert!(command("/x/claude-agent-acp", &[]).is_claude_adapter());
        assert!(
            command("npx", &["-y", "@agentclientprotocol/claude-agent-acp"]).is_claude_adapter()
        );
        assert!(!command("/x/other-acp", &[]).is_claude_adapter());
    }
}
