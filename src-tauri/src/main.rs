#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = dgrid_lib::run_mcp_tools() {
        std::process::exit(code);
    }
    dgrid_lib::run()
}
