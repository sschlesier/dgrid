use serde::Deserialize;
use tauri::State;

use crate::ai::{self, ChatMessage, API_KEY_ACCOUNT};
use crate::cancellation;
use crate::error::DgridError;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatRequest {
    pub base_url: String,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    /// Key to use instead of the saved one (Test connection with a typed key).
    pub api_key: Option<String>,
    /// Lets `cancel_ai_chat` find this request.
    pub request_id: Option<String>,
}

/// A typed key wins over the saved one; the saved key is read only when none was typed.
fn resolve_api_key(
    typed: Option<String>,
    saved: impl FnOnce() -> Option<String>,
) -> Option<String> {
    typed.filter(|k| !k.is_empty()).or_else(saved)
}

#[tauri::command]
pub async fn ai_chat(
    state: State<'_, AppState>,
    request: AiChatRequest,
) -> Result<String, DgridError> {
    let api_key = resolve_api_key(request.api_key, || state.passwords.get(API_KEY_ACCOUNT));

    let request_id = request.request_id.as_deref();
    let token = cancellation::register(&state.ai_tokens, request_id).await;
    let result = ai::send_chat(
        &request.base_url,
        &request.model,
        api_key.as_deref(),
        &request.messages,
        &token,
    )
    .await;
    cancellation::release(&state.ai_tokens, request_id, &token).await;
    result
}

#[tauri::command]
pub async fn cancel_ai_chat(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), DgridError> {
    if let Some(token) = state.ai_tokens.write().await.remove(&request_id) {
        token.cancel();
    }
    Ok(())
}

/// Whether a key is saved. The key itself is never returned.
#[tauri::command]
pub fn has_ai_api_key(state: State<'_, AppState>) -> bool {
    state.passwords.get(API_KEY_ACCOUNT).is_some()
}

#[tauri::command]
pub fn set_ai_api_key(state: State<'_, AppState>, api_key: String) -> Result<(), DgridError> {
    if api_key.trim().is_empty() {
        return Err(DgridError::Validation("API key is empty".into()));
    }
    state.passwords.set(API_KEY_ACCOUNT, api_key.trim())
}

#[tauri::command]
pub fn clear_ai_api_key(state: State<'_, AppState>) -> Result<(), DgridError> {
    state.passwords.delete(API_KEY_ACCOUNT);
    if state.passwords.get(API_KEY_ACCOUNT).is_some() {
        return Err(DgridError::Keyring("Failed to remove the API key".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_key_wins_and_the_saved_key_is_not_read() {
        let key = resolve_api_key(Some("typed".into()), || panic!("saved key read"));
        assert_eq!(key.as_deref(), Some("typed"));
    }

    #[test]
    fn saved_key_is_used_without_a_typed_key() {
        assert_eq!(
            resolve_api_key(None, || Some("saved".into())).as_deref(),
            Some("saved")
        );
        assert_eq!(
            resolve_api_key(Some(String::new()), || Some("saved".into())).as_deref(),
            Some("saved")
        );
    }

    #[test]
    fn no_key_anywhere_is_none() {
        assert_eq!(resolve_api_key(None, || None), None);
    }
}
