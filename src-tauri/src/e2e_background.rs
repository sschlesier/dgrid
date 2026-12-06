//! Debug-only macOS mode that runs the app under test without taking focus.

use tauri::Manager;

const ENV_VAR: &str = "DGRID_E2E_BACKGROUND";

/// One level below `NSNormalWindowLevel`, as tao's `always_on_bottom` uses.
const BELOW_NORMAL_WINDOW_LEVEL: isize = -1;

pub fn requested() -> bool {
    is_requested(std::env::var(ENV_VAR).ok().as_deref())
}

fn is_requested(value: Option<&str>) -> bool {
    value == Some("1")
}

/// Creates the configured windows hidden, so they can be lowered before they appear.
pub fn configure_windows<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    for window in &mut context.config_mut().app.windows {
        window.focus = false;
        window.visible = false;
    }
}

/// Shows the windows below those of other apps.
pub fn show_windows<R: tauri::Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    for window in app.webview_windows().values() {
        // `WindowConfig::always_on_bottom` is lost in tao, whose builder clears it
        // when `always_on_top` is applied afterwards.
        window.set_always_on_bottom(true)?;
        window.with_webview(|webview| {
            // A covered window makes WebKit report the page as hidden, which freezes CSS
            // animations and animation frames that the UI and the specs wait on.
            let view = webview.inner().cast::<objc2::runtime::AnyObject>();
            let ns_window = webview.ns_window().cast::<objc2::runtime::AnyObject>();
            unsafe {
                let _: () = objc2::msg_send![view, _setWindowOcclusionDetectionEnabled: false];
                // Applied here, on the main thread, so the level is set before the first show.
                let _: () = objc2::msg_send![ns_window, setLevel: BELOW_NORMAL_WINDOW_LEVEL];
            }
        })?;
        window.show()?;
    }
    Ok(())
}

pub fn configure_app<R: tauri::Runtime>(app: &mut tauri::App<R>) {
    // The webview activates the application when it is created; a prohibited app cannot be.
    app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
}

#[cfg(test)]
mod tests {
    use super::is_requested;

    #[test]
    fn requested_only_by_one() {
        assert!(is_requested(Some("1")));
    }

    #[test]
    fn not_requested_when_unset() {
        assert!(!is_requested(None));
    }

    #[test]
    fn not_requested_by_other_values() {
        for value in ["0", "", "true", "yes", "11"] {
            assert!(
                !is_requested(Some(value)),
                "{value:?} must not enable the mode"
            );
        }
    }
}
