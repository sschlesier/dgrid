//! The metadata tools the AI chat may call. They only read, and their results never carry a
//! value from a document: no server error text, view pipelines, validators or index filters.

use std::future::Future;
use std::time::Duration;

use futures_util::TryStreamExt;
use mongodb::bson::{doc, Bson, Document};
use mongodb::error::ErrorKind;
use mongodb::results::{CollectionSpecification, CollectionType};
use mongodb::Client;
use serde_json::{json, Map, Value};

use crate::commands::databases::{get_i64, sample_schema};
use crate::pool::ConnectionPool;

pub const MAX_NAMES: usize = 200;
pub const MAX_FIELDS: usize = 200;
pub const MAX_INDEXES: usize = 50;
pub const MAX_RESULT_CHARS: usize = 20_000;

/// Server time limit of a lookup that reads a collection. Cancelling stops only the wait.
const MAX_TIME: Duration = Duration::from_secs(30);

/// What one tool call sends back to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolResult {
    pub ok: bool,
    pub content: String,
}

/// The tools offered to the model, and how to run them.
pub trait ToolHost: Sync {
    /// The `tools` array of a chat completion request.
    fn definitions(&self) -> Value;
    /// Run one call. A failure is a result for the model, never an error of the send.
    fn run(&self, name: &str, arguments: &str) -> impl Future<Output = ToolResult> + Send;
}

/// The metadata tools of one connection, fixed when the question is sent.
pub struct MetadataTools<'a> {
    pool: &'a ConnectionPool,
    connection_id: String,
    /// The client and its generation when the question was sent.
    connection: Option<(Client, u64)>,
    /// Whether errors carry MongoDB's message, which can quote document values.
    error_messages: bool,
    max_time: Duration,
}

impl<'a> MetadataTools<'a> {
    pub async fn new(
        pool: &'a ConnectionPool,
        connection_id: &str,
        error_messages: bool,
    ) -> MetadataTools<'a> {
        MetadataTools {
            pool,
            connection_id: connection_id.to_string(),
            connection: pool.get_client_generation(connection_id).await,
            error_messages,
            max_time: MAX_TIME,
        }
    }

    async fn call(&self, name: &str, arguments: &str) -> Result<String, Failure> {
        let parameters = parameters(name).ok_or_else(|| format!("Unknown tool '{name}'"))?;
        let args = parse_arguments(arguments, parameters)?;
        // The user may have disconnected since the question was sent, and connected again.
        let current = self.pool.get_client_generation(&self.connection_id).await;
        let client = match (&self.connection, current) {
            (Some((client, sent)), Some((_, now))) if *sent == now => client,
            _ => return Err("The connection is not connected".to_string().into()),
        };
        match name {
            "list_databases" => list_databases(client).await,
            "list_collections" => list_collections(client, &args[0]).await,
            "get_fields" => get_fields(client, &args[0], &args[1], self.max_time).await,
            "list_indexes" => list_indexes(client, &args[0], &args[1], self.max_time).await,
            _ => get_collection_stats(client, &args[0], &args[1], self.max_time).await,
        }
    }
}

impl ToolHost for MetadataTools<'_> {
    fn definitions(&self) -> Value {
        TOOLS
            .iter()
            .map(|(name, description, parameters)| {
                let properties: Map<String, Value> = parameters
                    .iter()
                    .map(|p| (p.to_string(), json!({ "type": "string" })))
                    .collect();
                json!({
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": description,
                        "parameters": {
                            "type": "object",
                            "properties": properties,
                            "required": parameters,
                            "additionalProperties": false,
                        },
                    },
                })
            })
            .collect()
    }

    async fn run(&self, name: &str, arguments: &str) -> ToolResult {
        match self.call(name, arguments).await {
            Ok(content) => ToolResult { ok: true, content },
            Err(failure) => ToolResult {
                ok: false,
                content: error_content(&match failure {
                    Failure::Message(message) => message,
                    Failure::Mongo(error) => describe(error, self.error_messages),
                }),
            },
        }
    }
}

const DATABASE: &[&str] = &["database"];
const COLLECTION: &[&str] = &["database", "collection"];

const TOOLS: &[(&str, &str, &[&str])] = &[
    (
        "list_databases",
        "List the databases on this connection.",
        &[],
    ),
    (
        "list_collections",
        "List the collections and views of a database.",
        DATABASE,
    ),
    (
        "get_fields",
        "Get the field names and types of a collection, from a sample of its documents.",
        COLLECTION,
    ),
    (
        "list_indexes",
        "List the indexes of a collection.",
        COLLECTION,
    ),
    (
        "get_collection_stats",
        "Get the document count and data size of a collection.",
        COLLECTION,
    ),
];

fn parameters(name: &str) -> Option<&'static [&'static str]> {
    TOOLS.iter().find(|tool| tool.0 == name).map(|tool| tool.2)
}

/// The argument values in the order of `parameters`.
fn parse_arguments(arguments: &str, parameters: &[&str]) -> Result<Vec<String>, String> {
    let text = arguments.trim();
    let object: Map<String, Value> = if text.is_empty() || text == "null" {
        Map::new()
    } else {
        serde_json::from_str(text)
            .map_err(|_| "Bad arguments: expected a JSON object".to_string())?
    };
    if let Some(extra) = object.keys().find(|k| !parameters.contains(&k.as_str())) {
        return Err(format!("Bad arguments: unexpected '{extra}'"));
    }
    parameters
        .iter()
        .map(|name| match object.get(*name).and_then(Value::as_str) {
            Some(value) if !value.is_empty() => Ok(value.to_string()),
            _ => Err(format!(
                "Bad arguments: '{name}' must be a non-empty string"
            )),
        })
        .collect()
}

fn error_content(message: &str) -> String {
    // Escaping can lengthen the text, so the cap leaves room for the worst case.
    let mut kept: String = message.chars().take(MAX_RESULT_CHARS / 8).collect();
    if kept.len() < message.len() {
        kept.push_str(" … (the rest of the message was cut)");
    }
    let message = kept;
    json!({ "error": message }).to_string()
}

enum Failure {
    Message(String),
    Mongo(mongodb::error::Error),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Message(message)
    }
}

impl From<mongodb::error::Error> for Failure {
    fn from(error: mongodb::error::Error) -> Self {
        Failure::Mongo(error)
    }
}

/// The server's message can quote document values, so it is passed on only when asked for.
fn describe(error: mongodb::error::Error, with_message: bool) -> String {
    match &*error.kind {
        ErrorKind::Command(command) => {
            let code = format!(
                "MongoDB returned error {} ({})",
                command.code, command.code_name
            );
            if with_message {
                format!("{code}: {}", command.message)
            } else {
                code
            }
        }
        ErrorKind::ServerSelection { .. } | ErrorKind::Io(_) => {
            "MongoDB could not be reached".into()
        }
        _ => "The MongoDB operation failed".into(),
    }
}

/// Render `{ <key>: items }` within the item and size caps, saying what was cut.
fn render(
    key: &str,
    mut items: Vec<Value>,
    cap: usize,
    extra: Map<String, Value>,
) -> Result<String, Failure> {
    let total = items.len();
    items.truncate(cap);
    loop {
        let mut result = extra.clone();
        if items.len() < total {
            result.insert(
                "truncated".into(),
                format!(
                    "Only {} of {total} {key} are shown; {} were cut.",
                    items.len(),
                    total - items.len()
                )
                .into(),
            );
        }
        result.insert(key.into(), Value::Array(items.clone()));
        let text = Value::Object(result).to_string();
        if text.chars().count() <= MAX_RESULT_CHARS || items.pop().is_none() {
            return Ok(text);
        }
    }
}

async fn list_databases(client: &Client) -> Result<String, Failure> {
    let mut names = client.list_database_names().await?;
    names.sort();
    let names = names.into_iter().map(Value::from).collect();
    render("databases", names, MAX_NAMES, Map::new())
}

/// A database exists only while it has collections.
async fn collection_specs(
    client: &Client,
    database: &str,
) -> Result<Vec<CollectionSpecification>, Failure> {
    let mut specs: Vec<CollectionSpecification> = client
        .database(database)
        .list_collections()
        .await?
        .try_collect()
        .await?;
    if specs.is_empty() {
        return Err(format!("Database '{database}' does not exist").into());
    }
    specs.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(specs)
}

async fn require_collection(
    client: &Client,
    database: &str,
    collection: &str,
) -> Result<CollectionType, Failure> {
    collection_specs(client, database)
        .await?
        .into_iter()
        .find(|spec| spec.name == collection)
        .map(|spec| spec.collection_type)
        .ok_or_else(|| {
            format!("Collection '{collection}' does not exist in database '{database}'").into()
        })
}

async fn list_collections(client: &Client, database: &str) -> Result<String, Failure> {
    let collections = collection_specs(client, database)
        .await?
        .into_iter()
        .map(|spec| {
            let kind = match spec.collection_type {
                CollectionType::View => "view",
                _ => "collection",
            };
            json!({ "name": spec.name, "type": kind })
        })
        .collect();
    render("collections", collections, MAX_NAMES, Map::new())
}

async fn get_fields(
    client: &Client,
    database: &str,
    collection: &str,
    max_time: Duration,
) -> Result<String, Failure> {
    require_collection(client, database, collection).await?;
    let schema = sample_schema(&client.database(database), collection, Some(max_time)).await?;
    let fields = schema
        .fields
        .iter()
        .map(|name| json!({ "name": name, "types": schema.field_types.get(name) }))
        .collect();
    let mut extra = Map::new();
    extra.insert("sampledDocuments".into(), schema.sample_size.into());
    render("fields", fields, MAX_FIELDS, extra)
}

async fn list_indexes(
    client: &Client,
    database: &str,
    collection: &str,
    max_time: Duration,
) -> Result<String, Failure> {
    require_collection(client, database, collection).await?;
    let indexes: Vec<mongodb::IndexModel> = client
        .database(database)
        .collection::<Document>(collection)
        .list_indexes()
        .max_time(max_time)
        .await?
        .try_collect()
        .await?;
    let indexes = indexes
        .into_iter()
        .map(|index| {
            // An array keeps the order of a compound index.
            let keys: Vec<Value> = index
                .keys
                .into_iter()
                .map(|(field, order)| {
                    json!({ "field": field, "order": Bson::into_relaxed_extjson(order) })
                })
                .collect();
            let options = index.options.unwrap_or_default();
            json!({
                "name": options.name,
                "keys": keys,
                "unique": options.unique.unwrap_or(false),
                "sparse": options.sparse.unwrap_or(false),
                "expireAfterSeconds": options.expire_after.map(|d| d.as_secs()),
            })
        })
        .collect();
    render("indexes", indexes, MAX_INDEXES, Map::new())
}

async fn get_collection_stats(
    client: &Client,
    database: &str,
    collection: &str,
    max_time: Duration,
) -> Result<String, Failure> {
    let kind = require_collection(client, database, collection).await?;
    // Neither has stats of its own, so they are counted.
    if matches!(kind, CollectionType::View | CollectionType::Timeseries) {
        let count = client
            .database(database)
            .collection::<Document>(collection)
            .count_documents(doc! {})
            .max_time(max_time)
            .await?;
        return Ok(json!({
            "documentCount": count,
            "size": "not available for views and time-series collections",
        })
        .to_string());
    }
    // A sharded collection answers with one document per shard.
    let shards: Vec<Document> = client
        .database(database)
        .collection::<Document>(collection)
        .aggregate(vec![doc! { "$collStats": { "storageStats": {} } }])
        .max_time(max_time)
        .await?
        .try_collect()
        .await?;
    match totals(&shards) {
        Some((count, size)) => Ok(json!({ "documentCount": count, "sizeBytes": size }).to_string()),
        None => Err(format!("Stats are not available for '{collection}'").into()),
    }
}

/// The document count and data size over all shards, or `None` when any of them is unknown.
fn totals(shards: &[Document]) -> Option<(i64, i64)> {
    let total = |key: &str| -> Option<i64> {
        shards
            .iter()
            .map(|shard| get_i64(shard.get_document("storageStats").ok()?, key))
            .sum()
    };
    if shards.is_empty() {
        return None;
    }
    Some((total("count")?, total("size")?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::MongoConnectionOptions;
    use crate::test_mongo;
    use mongodb::options::IndexOptions;
    use mongodb::IndexModel;

    const SECRET: &str = "secret-value-7f3a";

    async fn pool() -> ConnectionPool {
        let pool = ConnectionPool::new();
        pool.connect(
            "conn",
            MongoConnectionOptions {
                uri: test_mongo::uri(),
                database: None,
            },
        )
        .await
        .unwrap();
        pool
    }

    /// A fresh database with a `users` collection holding two documents.
    async fn seeded(database: &str) -> mongodb::Database {
        let db = test_mongo::client().await.database(database);
        db.drop().await.unwrap();
        db.collection::<Document>("users")
            .insert_many([
                doc! { "_id": 1, "email": SECRET, "age": 30, "profile": { "city": SECRET } },
                doc! { "_id": 2, "email": SECRET, "age": "unknown" },
            ])
            .await
            .unwrap();
        db
    }

    async fn run(pool: &ConnectionPool, name: &str, arguments: Value) -> ToolResult {
        let tools = MetadataTools::new(pool, "conn", false).await;
        tools.run(name, &arguments.to_string()).await
    }

    async fn ok(pool: &ConnectionPool, name: &str, arguments: Value) -> Value {
        let result = run(pool, name, arguments).await;
        assert!(result.ok, "{name}: {}", result.content);
        assert!(!result.content.contains(SECRET), "{}", result.content);
        serde_json::from_str(&result.content).unwrap()
    }

    async fn failure(pool: &ConnectionPool, name: &str, arguments: Value) -> String {
        let result = run(pool, name, arguments).await;
        assert!(!result.ok, "{name}: {}", result.content);
        assert!(!result.content.contains(SECRET), "{}", result.content);
        let json: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 1, "{json}");
        json["error"].as_str().unwrap().to_string()
    }

    fn on(database: &str, collection: &str) -> Value {
        json!({ "database": database, "collection": collection })
    }

    #[tokio::test]
    async fn offers_the_five_metadata_tools() {
        let pool = ConnectionPool::new();
        let tools = MetadataTools::new(&pool, "conn", false).await.definitions();

        let names: Vec<&str> = tools
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "list_databases",
                "list_collections",
                "get_fields",
                "list_indexes",
                "get_collection_stats"
            ]
        );
        assert_eq!(
            tools[2]["function"]["parameters"]["required"],
            json!(["database", "collection"])
        );
    }

    #[tokio::test]
    async fn lists_databases_and_collections() {
        let db = seeded("tools_lists").await;
        db.run_command(doc! { "create": "recent", "viewOn": "users",
        "pipeline": [{ "$match": { "email": SECRET } }] })
            .await
            .unwrap();
        let pool = pool().await;

        let databases = ok(&pool, "list_databases", json!({})).await;
        assert!(databases["databases"]
            .as_array()
            .unwrap()
            .contains(&json!("tools_lists")));

        let collections = ok(
            &pool,
            "list_collections",
            json!({ "database": "tools_lists" }),
        )
        .await;
        let listed = collections["collections"].as_array().unwrap();
        assert!(listed.contains(&json!({ "name": "users", "type": "collection" })));
        assert!(listed.contains(&json!({ "name": "recent", "type": "view" })));
    }

    #[tokio::test]
    async fn reports_field_names_and_types() {
        seeded("tools_fields").await;
        let pool = pool().await;

        let result = ok(&pool, "get_fields", on("tools_fields", "users")).await;

        assert_eq!(result["sampledDocuments"], 2);
        let fields = result["fields"].as_array().unwrap();
        assert_eq!(fields[0], json!({ "name": "_id", "types": ["int"] }));
        assert!(fields.contains(&json!({ "name": "age", "types": ["int", "string"] })));
        assert!(fields.contains(&json!({ "name": "profile.city", "types": ["string"] })));
    }

    #[tokio::test]
    async fn lists_indexes_keeping_key_order_and_leaving_out_filters() {
        let db = seeded("tools_indexes").await;
        db.collection::<Document>("users")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "z": 1, "a": -1 })
                    .options(
                        IndexOptions::builder()
                            .name("za".to_string())
                            .unique(true)
                            .partial_filter_expression(doc! { "owner": SECRET })
                            .build(),
                    )
                    .build(),
            )
            .await
            .unwrap();
        db.collection::<Document>("users")
            .create_index(
                IndexModel::builder()
                    .keys(doc! { "seen": 1 })
                    .options(
                        IndexOptions::builder()
                            .sparse(true)
                            .expire_after(Duration::from_secs(60))
                            .build(),
                    )
                    .build(),
            )
            .await
            .unwrap();
        let pool = pool().await;

        let result = ok(&pool, "list_indexes", on("tools_indexes", "users")).await;

        let indexes = result["indexes"].as_array().unwrap();
        assert!(indexes.contains(&json!({
            "name": "za",
            "keys": [{ "field": "z", "order": 1 }, { "field": "a", "order": -1 }],
            "unique": true,
            "sparse": false,
            "expireAfterSeconds": null,
        })));
        assert!(indexes.contains(&json!({
            "name": "seen_1",
            "keys": [{ "field": "seen", "order": 1 }],
            "unique": false,
            "sparse": true,
            "expireAfterSeconds": 60,
        })));
    }

    #[tokio::test]
    async fn reports_document_count_and_size() {
        seeded("tools_stats").await;
        let pool = pool().await;

        let result = ok(&pool, "get_collection_stats", on("tools_stats", "users")).await;

        assert_eq!(result["documentCount"], 2);
        assert!(result["sizeBytes"].as_i64().unwrap() > 0);
    }

    #[tokio::test]
    async fn a_missing_database_or_collection_is_an_error() {
        seeded("tools_missing").await;
        let pool = pool().await;

        let message = failure(
            &pool,
            "list_collections",
            json!({ "database": "tools_nope" }),
        )
        .await;
        assert!(message.contains("does not exist"), "{message}");
        for tool in ["get_fields", "list_indexes", "get_collection_stats"] {
            for (database, collection) in [("tools_nope", "users"), ("tools_missing", "nope")] {
                let message = failure(&pool, tool, on(database, collection)).await;
                assert!(message.contains("does not exist"), "{tool}: {message}");
            }
        }
    }

    #[tokio::test]
    async fn a_view_reports_its_document_count_alone() {
        let db = seeded("tools_view_stats").await;
        db.run_command(doc! { "create": "v", "viewOn": "users", "pipeline": [] })
            .await
            .unwrap();
        let pool = pool().await;

        let result = ok(&pool, "get_collection_stats", on("tools_view_stats", "v")).await;

        assert_eq!(result["documentCount"], 2);
        assert!(result.get("sizeBytes").is_none());
        assert!(result["size"]
            .as_str()
            .unwrap()
            .starts_with("not available"));
    }

    #[tokio::test]
    async fn server_error_text_is_not_passed_on() {
        let db = seeded("tools_error_text").await;
        db.run_command(doc! { "create": "broken", "viewOn": "users",
        "pipeline": [{ "$addFields": { "n": { "$toInt": "$email" } } }] })
            .await
            .unwrap();
        let pool = pool().await;

        let message = failure(&pool, "get_fields", on("tools_error_text", "broken")).await;

        assert!(message.starts_with("MongoDB returned error"), "{message}");
    }

    #[tokio::test]
    async fn bad_arguments_and_unknown_tools_are_errors() {
        let pool = pool().await;
        let tools = MetadataTools::new(&pool, "conn", false).await;

        for (name, arguments) in [
            ("list_collections", "not json"),
            ("list_collections", "[]"),
            ("list_collections", "{}"),
            ("list_collections", r#"{"database":""}"#),
            ("list_collections", r#"{"database":1}"#),
            ("list_collections", r#"{"database":"a","extra":"b"}"#),
            ("get_fields", r#"{"database":"a"}"#),
            ("drop_database", r#"{"database":"a"}"#),
        ] {
            let result = tools.run(name, arguments).await;
            assert!(!result.ok, "{name} {arguments}: {}", result.content);
        }
        assert!(tools.run("list_databases", "").await.ok);
        assert!(tools.run("list_databases", "null").await.ok);
    }

    #[tokio::test]
    async fn only_the_named_connection_is_reached_and_not_after_disconnecting() {
        let pool = pool().await;
        let other = MetadataTools::new(&pool, "other", false).await;
        assert!(!other.run("list_databases", "{}").await.ok);

        let tools = MetadataTools::new(&pool, "conn", false).await;
        pool.force_disconnect("conn").await;
        assert!(!tools.run("list_databases", "{}").await.ok);
    }

    fn assert_cut(result: &Value, key: &str, shown: usize, total: usize) {
        assert_eq!(result[key].as_array().unwrap().len(), shown);
        assert_eq!(
            result["truncated"],
            format!(
                "Only {shown} of {total} {key} are shown; {} were cut.",
                total - shown
            )
        );
    }

    #[tokio::test]
    async fn collection_names_are_cut_at_200() {
        let db = test_mongo::client().await.database("tools_many_names");
        db.drop().await.unwrap();
        for i in 0..201 {
            db.create_collection(format!("c{i:03}")).await.unwrap();
        }
        let pool = pool().await;

        let result = ok(
            &pool,
            "list_collections",
            json!({ "database": "tools_many_names" }),
        )
        .await;

        assert_cut(&result, "collections", 200, 201);
        db.drop().await.unwrap();
    }

    #[tokio::test]
    async fn fields_are_cut_at_200() {
        let db = seeded("tools_many_fields").await;
        let wide: Document = (0..250)
            .map(|i| (format!("f{i}"), Bson::Int32(i)))
            .collect();
        db.collection::<Document>("wide")
            .insert_one(wide)
            .await
            .unwrap();
        let pool = pool().await;

        let result = ok(&pool, "get_fields", on("tools_many_fields", "wide")).await;

        // 250 fields and the generated _id.
        assert_cut(&result, "fields", 200, 251);
    }

    #[tokio::test]
    async fn indexes_are_cut_at_50() {
        let db = seeded("tools_many_indexes").await;
        let models = (0..55).map(|i| {
            IndexModel::builder()
                .keys(doc! { format!("f{i}"): 1 })
                .build()
        });
        db.collection::<Document>("users")
            .create_indexes(models)
            .await
            .unwrap();
        let pool = pool().await;

        let result = ok(&pool, "list_indexes", on("tools_many_indexes", "users")).await;

        // 55 indexes and the _id index.
        assert_cut(&result, "indexes", 50, 56);
    }

    #[tokio::test]
    async fn a_result_is_cut_to_20000_characters() {
        let db = seeded("tools_long").await;
        let long: Document = (0..100)
            .map(|i| (format!("{}{i:03}", "f".repeat(400)), Bson::Int32(i)))
            .collect();
        db.collection::<Document>("long")
            .insert_one(long)
            .await
            .unwrap();
        let pool = pool().await;

        let result = run(&pool, "get_fields", on("tools_long", "long")).await;

        assert!(result.content.chars().count() <= 20_000);
        let json: Value = serde_json::from_str(&result.content).unwrap();
        let shown = json["fields"].as_array().unwrap().len();
        assert!(shown > 0 && shown < 101);
        assert_cut(&json, "fields", shown, 101);
    }

    #[test]
    fn a_long_error_stays_within_the_cap() {
        let content = error_content(&"\u{1}".repeat(100_000));
        assert!(content.chars().count() <= MAX_RESULT_CHARS);
        assert!(content.contains("was cut"));
        assert!(!error_content("short").contains("was cut"));
    }

    #[tokio::test]
    async fn extra_and_empty_arguments_are_rejected_for_a_database_that_exists() {
        seeded("tools_bad_args").await;
        let pool = pool().await;

        for arguments in [
            json!({ "database": "tools_bad_args", "extra": "x" }),
            json!({ "database": "" }),
        ] {
            let message = failure(&pool, "list_collections", arguments).await;
            assert!(message.starts_with("Bad arguments"), "{message}");
        }
    }

    #[tokio::test]
    async fn a_complete_result_says_nothing_was_cut() {
        seeded("tools_uncut").await;
        let pool = pool().await;

        let result = ok(
            &pool,
            "list_collections",
            json!({ "database": "tools_uncut" }),
        )
        .await;

        assert!(result.get("truncated").is_none(), "{result}");
    }

    #[tokio::test]
    async fn a_connection_made_after_the_question_was_sent_is_not_reached() {
        let later = ConnectionPool::new();
        let tools = MetadataTools::new(&later, "conn", false).await;
        let options = MongoConnectionOptions {
            uri: test_mongo::uri(),
            database: None,
        };
        later.connect("conn", options).await.unwrap();

        assert!(!tools.run("list_databases", "{}").await.ok);
    }

    #[tokio::test]
    async fn database_names_are_cut_at_200() {
        let client = test_mongo::client().await;
        // These sort last, so they do not push other tests' databases past the cap.
        let names: Vec<String> = (0..201).map(|i| format!("zz_cap_{i:03}")).collect();
        for name in &names {
            client.database(name).create_collection("c").await.unwrap();
        }
        let pool = pool().await;

        let result = ok(&pool, "list_databases", json!({})).await;

        assert_eq!(result["databases"].as_array().unwrap().len(), 200);
        assert!(result["truncated"].is_string());
        for name in &names {
            client.database(name).drop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_time_series_collection_reports_its_document_count_alone() {
        let db = seeded("tools_timeseries").await;
        db.run_command(doc! { "create": "readings", "timeseries": { "timeField": "at" } })
            .await
            .unwrap();
        db.collection::<Document>("readings")
            .insert_one(doc! { "at": mongodb::bson::DateTime::now() })
            .await
            .unwrap();
        let pool = pool().await;

        let result = ok(
            &pool,
            "get_collection_stats",
            on("tools_timeseries", "readings"),
        )
        .await;

        assert_eq!(result["documentCount"], 1);
        assert!(result.get("sizeBytes").is_none());
    }

    #[test]
    fn stats_are_summed_over_shards_and_never_assumed_zero() {
        let shard = doc! { "storageStats": { "count": 2, "size": 10 } };

        assert_eq!(totals(&[shard.clone(), shard.clone()]), Some((4, 20)));
        assert_eq!(totals(&[]), None);
        assert_eq!(
            totals(&[shard.clone(), doc! { "storageStats": { "size": 1 } }]),
            None
        );
        assert_eq!(totals(&[shard, doc! {}]), None);
    }

    #[tokio::test]
    async fn the_connection_named_by_the_tab_is_the_one_used() {
        let pool = ConnectionPool::new();
        let options = MongoConnectionOptions {
            uri: test_mongo::uri(),
            database: None,
        };
        pool.connect("second", options).await.unwrap();

        let tools = MetadataTools::new(&pool, "second", false).await;

        assert!(tools.run("list_databases", "{}").await.ok);
    }

    #[tokio::test]
    async fn an_error_carries_the_server_message_only_when_asked_for() {
        let db = seeded("tools_error_messages").await;
        db.run_command(doc! { "create": "broken", "viewOn": "users",
        "pipeline": [{ "$addFields": { "n": { "$toInt": "$email" } } }] })
            .await
            .unwrap();
        let pool = pool().await;
        let arguments = on("tools_error_messages", "broken").to_string();

        let tools = MetadataTools::new(&pool, "conn", true).await;
        let result = tools.run("get_fields", &arguments).await;

        assert!(!result.ok);
        assert!(result.content.contains(SECRET), "{}", result.content);
    }

    #[tokio::test]
    async fn a_slow_lookup_is_stopped_by_the_server_time_limit() {
        let db = seeded("tools_slow").await;
        db.collection::<Document>("users")
            .insert_many((10..300).map(|i| doc! { "_id": i }))
            .await
            .unwrap();
        let slow =
            "function() { const end = Date.now() + 20; while (Date.now() < end) {} return 1; }";
        db.run_command(doc! { "create": "slow", "viewOn": "users", "pipeline": [
            { "$addFields": { "n": { "$function": { "body": slow, "args": [], "lang": "js" } } } }
        ] })
        .await
        .unwrap();
        let pool = pool().await;
        let mut tools = MetadataTools::new(&pool, "conn", false).await;
        assert_eq!(tools.max_time, Duration::from_secs(30));
        tools.max_time = Duration::from_millis(100);
        let arguments = on("tools_slow", "slow").to_string();

        for name in ["get_fields", "get_collection_stats"] {
            let result = tools.run(name, &arguments).await;
            assert!(!result.ok, "{name}: {}", result.content);
            assert!(
                result.content.contains("MaxTimeMSExpired"),
                "{}",
                result.content
            );
        }
    }

    #[tokio::test]
    async fn disconnecting_and_connecting_again_does_not_revive_the_tools() {
        let pool = pool().await;
        let tools = MetadataTools::new(&pool, "conn", false).await;
        pool.force_disconnect("conn").await;
        let options = MongoConnectionOptions {
            uri: test_mongo::uri(),
            database: None,
        };
        pool.connect("conn", options).await.unwrap();

        assert!(!tools.run("list_databases", "{}").await.ok);
    }

    #[tokio::test]
    async fn index_and_stats_lookups_carry_the_server_time_limit() {
        let db = seeded("tools_profiled").await;
        let pool = pool().await;
        db.run_command(doc! { "profile": 2 }).await.unwrap();

        ok(&pool, "list_indexes", on("tools_profiled", "users")).await;
        ok(&pool, "get_collection_stats", on("tools_profiled", "users")).await;

        db.run_command(doc! { "profile": 0 }).await.unwrap();
        for filter in [
            doc! { "command.listIndexes": "users" },
            doc! { "command.pipeline.0.$collStats": { "$exists": true } },
        ] {
            let entry = db
                .collection::<Document>("system.profile")
                .find_one(filter.clone())
                .await
                .unwrap()
                .unwrap_or_else(|| panic!("not profiled: {filter}"));
            let command = entry.get_document("command").unwrap();
            assert_eq!(get_i64(command, "maxTimeMS"), Some(30_000), "{command}");
        }
    }
}
