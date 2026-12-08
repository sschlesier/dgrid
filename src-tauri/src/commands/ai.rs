use serde::Deserialize;
use tauri::ipc::Channel;
use tauri::State;

use crate::ai::{self, ChatEvent, ChatMessage, ChatOutcome, ModelList, API_KEY_ACCOUNT};
use crate::ai_tools::MetadataTools;
use crate::cancellation;
use crate::error::DgridError;
use crate::keyring::PasswordStorage;
use crate::pool::ConnectionPool;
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
    /// Offers the metadata tools for this connection; without it no tools are offered.
    pub tool_scope: Option<ToolScope>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolScope {
    pub connection_id: String,
    /// Tool errors carry MongoDB's message, which can quote document values.
    #[serde(default)]
    pub error_messages: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelsRequest {
    pub base_url: String,
    /// Key to use instead of the saved one.
    pub api_key: Option<String>,
}

/// A typed key wins over the saved one; the saved key is read only when none was typed.
fn resolve_api_key(
    typed: Option<String>,
    saved: impl FnOnce() -> Option<String>,
) -> Option<String> {
    typed.filter(|k| !k.is_empty()).or_else(saved)
}

async fn metadata_tools<'a>(pool: &'a ConnectionPool, scope: &ToolScope) -> MetadataTools<'a> {
    MetadataTools::new(pool, &scope.connection_id, scope.error_messages).await
}

#[tauri::command]
pub async fn ai_chat(
    state: State<'_, AppState>,
    request: AiChatRequest,
    on_event: Channel<ChatEvent>,
) -> Result<ChatOutcome, DgridError> {
    // Before the keychain read, which can wait on the user: a cancel must not be lost, and
    // the tools must hold the connection as it was when the question was sent.
    let request_id = request.request_id.as_deref();
    let token = cancellation::register(&state.ai_tokens, request_id).await;
    let tools = match &request.tool_scope {
        Some(scope) => Some(metadata_tools(&state.pool, scope).await),
        None => None,
    };
    let api_key = resolve_api_key(request.api_key, || state.passwords.get(API_KEY_ACCOUNT));
    let result = ai::send_chat(
        &request.base_url,
        &request.model,
        api_key.as_deref(),
        &request.messages,
        tools.as_ref(),
        // A closed webview has nobody left to tell.
        &|event| drop(on_event.send(event)),
        &token,
    )
    .await;
    cancellation::release(&state.ai_tokens, request_id, &token).await;
    result
}

#[tauri::command]
pub async fn list_ai_models(
    state: State<'_, AppState>,
    request: AiModelsRequest,
) -> Result<ModelList, DgridError> {
    load_models(state.passwords.as_ref(), request).await
}

async fn load_models(
    passwords: &dyn PasswordStorage,
    request: AiModelsRequest,
) -> Result<ModelList, DgridError> {
    let api_key = resolve_api_key(request.api_key, || passwords.get(API_KEY_ACCOUNT));
    ai::list_models(&request.base_url, api_key.as_deref()).await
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
    store_api_key(state.passwords.as_ref(), &api_key)
}

fn store_api_key(passwords: &dyn PasswordStorage, api_key: &str) -> Result<(), DgridError> {
    if api_key.trim().is_empty() {
        return Err(DgridError::Validation("API key is empty".into()));
    }
    passwords.set(API_KEY_ACCOUNT, api_key.trim())
}

#[tauri::command]
pub fn clear_ai_api_key(state: State<'_, AppState>) -> Result<(), DgridError> {
    remove_api_key(state.passwords.as_ref())
}

fn remove_api_key(passwords: &dyn PasswordStorage) -> Result<(), DgridError> {
    passwords.delete(API_KEY_ACCOUNT);
    if passwords.get(API_KEY_ACCOUNT).is_some() {
        return Err(DgridError::Keyring("Failed to remove the API key".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::MemoryPasswordStorage;

    #[test]
    fn blank_key_is_rejected_and_stores_nothing() {
        let store = MemoryPasswordStorage::new();
        assert!(matches!(
            store_api_key(&store, "   "),
            Err(DgridError::Validation(_))
        ));
        assert!(store.get(API_KEY_ACCOUNT).is_none());
    }

    #[test]
    fn key_is_stored_trimmed() {
        let store = MemoryPasswordStorage::new();
        store_api_key(&store, "  sk-1 \n").unwrap();
        assert_eq!(store.get(API_KEY_ACCOUNT).as_deref(), Some("sk-1"));
    }

    #[test]
    fn remove_deletes_the_key() {
        let store = MemoryPasswordStorage::new();
        store_api_key(&store, "sk-1").unwrap();
        remove_api_key(&store).unwrap();
        assert!(store.get(API_KEY_ACCOUNT).is_none());
    }

    #[test]
    fn remove_errors_when_the_key_is_still_there() {
        struct Stuck;
        impl PasswordStorage for Stuck {
            fn get(&self, _: &str) -> Option<String> {
                Some("sk-1".into())
            }
            fn set(&self, _: &str, _: &str) -> Result<(), DgridError> {
                Ok(())
            }
            fn delete(&self, _: &str) {}
        }
        assert!(matches!(
            remove_api_key(&Stuck),
            Err(DgridError::Keyring(_))
        ));
    }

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

    /// Load models with `sk-saved` in the keyring and return the request the provider got.
    async fn models_request(typed: Option<&str>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 1024];
            while !raw.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut buf).await.unwrap();
                assert!(n > 0, "request ended early");
                raw.extend_from_slice(&buf[..n]);
            }
            let body = r#"{"data":[]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&raw).to_ascii_lowercase()
        });
        let store = MemoryPasswordStorage::new();
        store_api_key(&store, "sk-saved").unwrap();
        let request = AiModelsRequest {
            base_url,
            api_key: typed.map(str::to_string),
        };

        load_models(&store, request).await.unwrap();

        server.await.unwrap()
    }

    #[tokio::test]
    async fn loading_models_sends_the_saved_key() {
        let raw = models_request(None).await;
        assert!(raw.contains("authorization: bearer sk-saved"), "{raw}");
    }

    #[tokio::test]
    async fn loading_models_sends_a_typed_key_over_the_saved_one() {
        let raw = models_request(Some("sk-typed")).await;
        assert!(raw.contains("authorization: bearer sk-typed"), "{raw}");
    }

    #[tokio::test]
    async fn the_scope_decides_whether_tool_errors_carry_the_server_message() {
        use crate::ai_tools::ToolHost;
        use crate::pool::MongoConnectionOptions;
        use mongodb::bson::{doc, Document};

        let db = crate::test_mongo::client().await.database("ai_scope");
        db.drop().await.unwrap();
        db.collection::<Document>("users")
            .insert_one(doc! { "email": "secret-address" })
            .await
            .unwrap();
        db.run_command(doc! { "create": "broken", "viewOn": "users",
        "pipeline": [{ "$addFields": { "n": { "$toInt": "$email" } } }] })
            .await
            .unwrap();
        let pool = ConnectionPool::new();
        let options = MongoConnectionOptions {
            uri: crate::test_mongo::uri(),
            database: None,
        };
        pool.connect("conn", options).await.unwrap();
        let arguments = r#"{"database":"ai_scope","collection":"broken"}"#;

        for (scope, quoted) in [
            (r#"{"connectionId":"conn"}"#, false),
            (r#"{"connectionId":"conn","errorMessages":false}"#, false),
            (r#"{"connectionId":"conn","errorMessages":true}"#, true),
        ] {
            let scope: ToolScope = serde_json::from_str(scope).unwrap();
            let tools = metadata_tools(&pool, &scope).await;

            let result = tools.run("get_fields", arguments).await;

            assert!(!result.ok);
            assert_eq!(result.content.contains("secret-address"), quoted);
        }
    }
}
