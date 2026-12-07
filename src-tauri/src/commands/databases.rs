use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::bson_ser;
use crate::error::DgridError;
use crate::state::AppState;

// --- Response types (matching contracts.ts) ---

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInfo {
    pub name: String,
    pub size_on_disk: i64,
    pub empty: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionInfo {
    pub name: String,
    #[serde(rename = "type")]
    pub collection_type: String,
    pub document_count: i64,
    pub avg_document_size: f64,
    pub total_size: i64,
    pub indexes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub key: serde_json::Value,
    pub unique: bool,
    pub sparse: bool,
    pub expire_after_seconds: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionSchemaResponse {
    pub fields: Vec<String>,
    pub sample_size: usize,
    /// Type names seen per field in the sample, keyed by the same paths as `fields`.
    pub field_types: std::collections::BTreeMap<String, Vec<String>>,
}

// --- Helpers ---

async fn get_collection_stats(db: &mongodb::Database, collection_name: &str) -> (i64, f64, i64) {
    // Try $collStats first
    if let Ok(mut cursor) = db
        .collection::<Document>(collection_name)
        .aggregate(vec![doc! { "$collStats": { "storageStats": {} } }])
        .await
    {
        use futures_util::StreamExt;
        if let Some(Ok(result)) = cursor.next().await {
            if let Ok(storage_stats) = result.get_document("storageStats") {
                let count = get_i64(storage_stats, "count").unwrap_or(0);
                let avg_obj_size = get_f64(storage_stats, "avgObjSize").unwrap_or(0.0);
                let size = get_i64(storage_stats, "size").unwrap_or(0);
                return (count, avg_obj_size, size);
            }
        }
    }

    // Fallback: just get document count
    let count = db
        .collection::<Document>(collection_name)
        .count_documents(doc! {})
        .await
        .unwrap_or(0);

    (count as i64, 0.0, 0)
}

pub(crate) fn get_i64(doc: &Document, key: &str) -> Option<i64> {
    match doc.get(key)? {
        Bson::Int32(v) => Some(*v as i64),
        Bson::Int64(v) => Some(*v),
        Bson::Double(v) => Some(*v as i64),
        _ => None,
    }
}

fn get_f64(doc: &Document, key: &str) -> Option<f64> {
    match doc.get(key)? {
        Bson::Int32(v) => Some(*v as f64),
        Bson::Int64(v) => Some(*v as f64),
        Bson::Double(v) => Some(*v),
        _ => None,
    }
}

async fn fetch_collection_specs(
    state: &AppState,
    id: &str,
    database: &str,
) -> Result<
    (
        mongodb::Database,
        Vec<mongodb::results::CollectionSpecification>,
    ),
    DgridError,
> {
    let client = state
        .pool
        .get_client(id)
        .await
        .ok_or_else(|| DgridError::NotFound {
            entity: "Connection".into(),
            id: id.to_string(),
        })?;

    let db = client.database(database);

    use futures_util::TryStreamExt;
    let specs = db
        .list_collections()
        .await
        .map_err(|e| DgridError::Database(e.to_string()))?
        .try_collect()
        .await
        .map_err(|e| DgridError::Database(e.to_string()))?;

    Ok((db, specs))
}

/// Recursively flatten a BSON document using dot-notation keys,
/// collecting just the key names (for schema discovery).
fn flatten_document_keys(doc: &Document, prefix: &str, keys: &mut Vec<String>) {
    for (key, value) in doc.iter() {
        let full_key = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };

        match value {
            Bson::Document(inner) => {
                flatten_document_keys(inner, &full_key, keys);
            }
            _ => {
                keys.push(full_key);
            }
        }
    }
}

fn bson_type_name(value: &Bson) -> &'static str {
    match value {
        Bson::Double(_) => "double",
        Bson::String(_) => "string",
        Bson::Array(_) => "array",
        Bson::Document(_) => "object",
        Bson::Boolean(_) => "bool",
        Bson::Null => "null",
        Bson::RegularExpression(_) => "regex",
        Bson::JavaScriptCode(_) | Bson::JavaScriptCodeWithScope(_) => "javascript",
        Bson::Int32(_) => "int",
        Bson::Int64(_) => "long",
        Bson::Timestamp(_) => "timestamp",
        Bson::Binary(_) => "binData",
        Bson::ObjectId(_) => "objectId",
        Bson::DateTime(_) => "date",
        Bson::Symbol(_) => "symbol",
        Bson::Decimal128(_) => "decimal",
        Bson::Undefined => "undefined",
        Bson::MaxKey => "maxKey",
        Bson::MinKey => "minKey",
        Bson::DbPointer(_) => "dbPointer",
    }
}

fn flatten_document_types(
    doc: &Document,
    prefix: &str,
    types: &mut std::collections::BTreeMap<String, Vec<String>>,
) {
    for (key, value) in doc.iter() {
        let full_key = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };
        if let Bson::Document(inner) = value {
            flatten_document_types(inner, &full_key, types);
        } else {
            let seen = types.entry(full_key).or_default();
            let name = bson_type_name(value).to_string();
            if !seen.contains(&name) {
                seen.push(name);
            }
        }
    }
}

/// The types seen for each flattened field across a batch of documents.
fn collect_field_types(docs: &[Document]) -> std::collections::BTreeMap<String, Vec<String>> {
    let mut types = std::collections::BTreeMap::new();
    for doc in docs {
        flatten_document_types(doc, "", &mut types);
    }
    for seen in types.values_mut() {
        seen.sort();
    }
    types
}

/// Collect the union of all flattened keys from a batch of documents, with _id first.
fn collect_columns(docs: &[Document]) -> Vec<String> {
    let mut key_set = indexmap::IndexSet::new();
    for doc in docs {
        let mut keys = Vec::new();
        flatten_document_keys(doc, "", &mut keys);
        for key in keys {
            key_set.insert(key);
        }
    }

    let mut columns = Vec::new();
    if key_set.swap_remove("_id") {
        columns.push("_id".to_string());
    }
    for key in key_set {
        columns.push(key);
    }
    columns
}

// --- Commands ---

#[tauri::command]
pub async fn get_databases(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<DatabaseInfo>, DgridError> {
    let client = state
        .pool
        .get_client(&id)
        .await
        .ok_or_else(|| DgridError::NotFound {
            entity: "Connection".into(),
            id: id.clone(),
        })?;

    let result = client
        .database("admin")
        .run_command(doc! { "listDatabases": 1 })
        .await
        .map_err(|e| DgridError::Database(e.to_string()))?;

    let databases = result
        .get_array("databases")
        .map_err(|e| DgridError::Database(e.to_string()))?;

    let mut infos = Vec::new();
    for db in databases {
        if let Bson::Document(db_doc) = db {
            infos.push(DatabaseInfo {
                name: db_doc.get_str("name").unwrap_or_default().to_string(),
                size_on_disk: get_i64(db_doc, "sizeOnDisk").unwrap_or(0),
                empty: db_doc.get_bool("empty").unwrap_or(false),
            });
        }
    }

    Ok(infos)
}

#[tauri::command]
pub async fn get_collections(
    state: State<'_, AppState>,
    id: String,
    database: String,
) -> Result<Vec<CollectionInfo>, DgridError> {
    let (db, collections) = fetch_collection_specs(&state, &id, &database).await?;

    let mut infos = Vec::new();
    for coll in &collections {
        let (count, avg_size, total_size) = get_collection_stats(&db, &coll.name).await;

        let coll_type = match coll.collection_type {
            mongodb::results::CollectionType::View => "view",
            _ => "collection",
        };

        infos.push(CollectionInfo {
            name: coll.name.clone(),
            collection_type: coll_type.to_string(),
            document_count: count,
            avg_document_size: avg_size,
            total_size,
            indexes: 0,
        });
    }

    infos.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(infos)
}

#[tauri::command]
pub async fn get_collections_fast(
    state: State<'_, AppState>,
    id: String,
    database: String,
) -> Result<Vec<CollectionInfo>, DgridError> {
    let (_db, collections) = fetch_collection_specs(&state, &id, &database).await?;

    let mut infos: Vec<CollectionInfo> = collections
        .iter()
        .map(|coll| {
            let coll_type = match coll.collection_type {
                mongodb::results::CollectionType::View => "view",
                _ => "collection",
            };
            CollectionInfo {
                name: coll.name.clone(),
                collection_type: coll_type.to_string(),
                document_count: 0,
                avg_document_size: 0.0,
                total_size: 0,
                indexes: 0,
            }
        })
        .collect();

    infos.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(infos)
}

#[tauri::command]
pub async fn get_all_collection_stats(
    state: State<'_, AppState>,
    id: String,
    database: String,
    collection_names: Vec<String>,
) -> Result<Vec<CollectionInfo>, DgridError> {
    let client = state
        .pool
        .get_client(&id)
        .await
        .ok_or_else(|| DgridError::NotFound {
            entity: "Connection".into(),
            id: id.clone(),
        })?;

    let db = client.database(&database);

    use futures_util::stream::{self, StreamExt};
    let mut results: Vec<CollectionInfo> = stream::iter(collection_names)
        .map(|name| {
            let db = db.clone();
            async move {
                let (count, avg_size, total_size) = get_collection_stats(&db, &name).await;

                CollectionInfo {
                    name,
                    collection_type: "collection".to_string(),
                    document_count: count,
                    avg_document_size: avg_size,
                    total_size,
                    indexes: 0,
                }
            }
        })
        .buffer_unordered(10)
        .collect()
        .await;

    results.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(results)
}

#[tauri::command]
pub async fn get_collection_stats_cmd(
    state: State<'_, AppState>,
    id: String,
    database: String,
    collection: String,
) -> Result<CollectionInfo, DgridError> {
    let client = state
        .pool
        .get_client(&id)
        .await
        .ok_or_else(|| DgridError::NotFound {
            entity: "Connection".into(),
            id: id.clone(),
        })?;

    let db = client.database(&database);
    let (count, avg_size, total_size) = get_collection_stats(&db, &collection).await;

    Ok(CollectionInfo {
        name: collection,
        collection_type: "collection".to_string(),
        document_count: count,
        avg_document_size: avg_size,
        total_size,
        indexes: 0,
    })
}

#[tauri::command]
pub async fn get_schema(
    state: State<'_, AppState>,
    id: String,
    database: String,
    collection: String,
) -> Result<CollectionSchemaResponse, DgridError> {
    let client = state
        .pool
        .get_client(&id)
        .await
        .ok_or_else(|| DgridError::NotFound {
            entity: "Connection".into(),
            id: id.clone(),
        })?;

    sample_schema(&client.database(&database), &collection, None)
        .await
        .map_err(|e| DgridError::Database(e.to_string()))
}

/// The field names and types seen in a sample of the collection's documents.
pub(crate) async fn sample_schema(
    db: &mongodb::Database,
    collection: &str,
    max_time: Option<std::time::Duration>,
) -> mongodb::error::Result<CollectionSchemaResponse> {
    use futures_util::TryStreamExt;
    let source = db.collection::<Document>(collection);
    let mut sample = source.aggregate(vec![doc! { "$sample": { "size": 100 } }]);
    if let Some(limit) = max_time {
        sample = sample.max_time(limit);
    }
    let docs: Vec<Document> = sample.await?.try_collect().await?;

    let fields = collect_columns(&docs);
    let field_types = collect_field_types(&docs);
    let sample_size = docs.len();

    Ok(CollectionSchemaResponse {
        fields,
        sample_size,
        field_types,
    })
}

#[tauri::command]
pub async fn list_indexes(
    state: State<'_, AppState>,
    id: String,
    database: String,
    collection: String,
) -> Result<Vec<IndexInfo>, DgridError> {
    let client = state
        .pool
        .get_client(&id)
        .await
        .ok_or_else(|| DgridError::NotFound {
            entity: "Connection".into(),
            id: id.clone(),
        })?;

    let coll = client
        .database(&database)
        .collection::<Document>(&collection);

    use futures_util::TryStreamExt;
    let indexes: Vec<mongodb::IndexModel> = coll
        .list_indexes()
        .await
        .map_err(|e| DgridError::Database(e.to_string()))?
        .try_collect()
        .await
        .map_err(|e| DgridError::Database(e.to_string()))?;

    let infos = indexes
        .iter()
        .map(|idx| {
            let key = serde_json::Value::Object(bson_ser::serialize_document(&idx.keys));
            let (name, unique, sparse, expire_after_seconds) = if let Some(opts) = &idx.options {
                (
                    opts.name.clone().unwrap_or_default(),
                    opts.unique.unwrap_or(false),
                    opts.sparse.unwrap_or(false),
                    opts.expire_after.map(|d| d.as_secs() as i64),
                )
            } else {
                (String::new(), false, false, None)
            };
            IndexInfo {
                name,
                key,
                unique,
                sparse,
                expire_after_seconds,
            }
        })
        .collect();

    Ok(infos)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_types_report_every_type_seen_for_a_field() {
        let docs = vec![
            doc! { "_id": 1, "age": 30, "user": { "name": "A" } },
            doc! { "_id": 2, "age": "thirty", "user": { "name": "B" } },
        ];
        let types = collect_field_types(&docs);
        assert_eq!(types["_id"], vec!["int"]);
        assert_eq!(types["age"], vec!["int", "string"]);
        assert_eq!(types["user.name"], vec!["string"]);
    }

    #[test]
    fn field_types_keys_match_the_field_list() {
        let docs = vec![doc! { "_id": 1, "a": { "b": true }, "c": [1, 2] }];
        let mut keys: Vec<String> = collect_field_types(&docs).into_keys().collect();
        let mut fields = collect_columns(&docs);
        keys.sort();
        fields.sort();
        assert_eq!(keys, fields);
    }

    #[test]
    fn flatten_simple_document() {
        let doc = doc! {
            "_id": "123",
            "name": "Alice",
            "age": 30
        };
        let mut keys = Vec::new();
        flatten_document_keys(&doc, "", &mut keys);
        assert!(keys.contains(&"_id".to_string()));
        assert!(keys.contains(&"name".to_string()));
        assert!(keys.contains(&"age".to_string()));
    }

    #[test]
    fn flatten_nested_document() {
        let doc = doc! {
            "user": {
                "name": "Alice",
                "address": {
                    "city": "NYC"
                }
            }
        };
        let mut keys = Vec::new();
        flatten_document_keys(&doc, "", &mut keys);
        assert!(keys.contains(&"user.name".to_string()));
        assert!(keys.contains(&"user.address.city".to_string()));
    }

    #[test]
    fn flatten_array_not_recursed() {
        let doc = doc! {
            "tags": ["a", "b"],
            "name": "test"
        };
        let mut keys = Vec::new();
        flatten_document_keys(&doc, "", &mut keys);
        assert!(keys.contains(&"tags".to_string()));
        assert!(keys.contains(&"name".to_string()));
    }

    #[test]
    fn collect_columns_id_first() {
        let docs = vec![
            doc! { "name": "Alice", "_id": "1", "age": 30 },
            doc! { "_id": "2", "email": "bob@test.com" },
        ];
        let columns = collect_columns(&docs);
        assert_eq!(columns[0], "_id");
        assert!(columns.contains(&"name".to_string()));
        assert!(columns.contains(&"age".to_string()));
        assert!(columns.contains(&"email".to_string()));
    }

    #[test]
    fn collect_columns_no_id() {
        let docs = vec![doc! { "name": "Alice" }];
        let columns = collect_columns(&docs);
        assert_eq!(columns, vec!["name"]);
    }

    #[test]
    fn collect_columns_empty() {
        let columns = collect_columns(&[]);
        assert!(columns.is_empty());
    }
}
