//! Lion Reader's full-text search service (prototype): a Tantivy index of
//! entries, synced from Postgres by the app, answering owner-filtered BM25
//! top-k queries over a private HTTP API. The app re-checks visibility in
//! Postgres for every hit, so a stale or wrong document here can cost a
//! result but never show a user an entry they can't see.
//!
//! Configuration (environment):
//! - `SEARCH_INDEX_DIR`: index directory, created if missing.
//! - `SEARCH_SERVICE_TOKEN`: shared secret; every route but `/health` needs
//!   `Authorization: Bearer <token>`.
//! - `SEARCH_LISTEN`: address to bind (default `127.0.0.1:7700`).
//! - `SEARCH_WRITER_HEAP_MB`: indexing memory budget (default 64).
//! - `SEARCH_MMAP_ADVICE`: `random` (default) or `normal`. Queries touch
//!   scattered pages (skip lists, posting blocks, fieldnorms, fast-field
//!   values), so kernel readahead on each fault mostly reads bytes nobody
//!   uses; `random` turns it off for the index's mappings.

mod schema;
mod search;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use tantivy::directory::{Advice, MmapDirectory};
use tantivy::{Index, IndexReader, IndexWriter, ReloadPolicy, TantivyDocument};
use uuid::Uuid;

use crate::schema::{ANALYZER, EntryDoc, Fields};

/// Upsert batches carry entry bodies (up to 300,000 characters each).
const MAX_BODY_BYTES: usize = 256 * 1024 * 1024;

struct AppState {
    index: Index,
    fields: Fields,
    reader: IndexReader,
    writer: Mutex<IndexWriter<TantivyDocument>>,
    /// The client's sync cursor, committed with the documents it covers so a
    /// crash can't leave the index ahead of or behind it. Tantivy keeps only
    /// the last commit's payload, so every commit re-sends it.
    payload: Mutex<Option<String>>,
    token: String,
}

type Shared = Arc<AppState>;

struct AppError(anyhow::Error);

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        eprintln!("error: {:#}", self.0);
        (StatusCode::INTERNAL_SERVER_ERROR, self.0.to_string()).into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for AppError {
    fn from(err: E) -> Self {
        AppError(err.into())
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let dir = std::env::var("SEARCH_INDEX_DIR")?;
    let token = std::env::var("SEARCH_SERVICE_TOKEN")
        .map_err(|_| anyhow::anyhow!("SEARCH_SERVICE_TOKEN must be set"))?;
    anyhow::ensure!(
        token.len() >= 32,
        "SEARCH_SERVICE_TOKEN must be at least 32 characters"
    );
    let listen: SocketAddr = std::env::var("SEARCH_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:7700".into())
        .parse()?;
    let heap_mb: usize = std::env::var("SEARCH_WRITER_HEAP_MB")
        .ok()
        .map(|v| v.parse())
        .transpose()?
        .unwrap_or(64);

    let advice = match std::env::var("SEARCH_MMAP_ADVICE").as_deref() {
        Ok("normal") => Advice::Normal,
        Ok("random") | Err(_) => Advice::Random,
        Ok(other) => anyhow::bail!("SEARCH_MMAP_ADVICE must be random or normal, not {other}"),
    };

    std::fs::create_dir_all(&dir)?;
    let (schema, fields) = schema::build_schema();
    let index = Index::open_or_create(MmapDirectory::open_with_madvice(&dir, advice)?, schema)?;
    index.tokenizers().register(ANALYZER, schema::analyzer());
    let reader = index
        .reader_builder()
        .reload_policy(ReloadPolicy::Manual)
        .try_into()?;
    let writer = index.writer(heap_mb * 1024 * 1024)?;
    let payload = index.load_metas()?.payload;

    let state = Arc::new(AppState {
        index,
        fields,
        reader,
        writer: Mutex::new(writer),
        payload: Mutex::new(payload),
        token,
    });

    let authed = Router::new()
        .route("/status", get(status))
        .route("/upsert", post(upsert))
        .route("/delete", post(delete))
        .route("/search", post(search_handler))
        .layer(middleware::from_fn_with_state(state.clone(), require_token));
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .merge(authed)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(listen).await?;
    eprintln!(
        "search service listening on {listen}, pid {}",
        std::process::id()
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

async fn require_token(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let presented = request
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    match presented {
        Some(presented) if constant_time_eq(presented.as_bytes(), state.token.as_bytes()) => {
            next.run(request).await
        }
        _ => StatusCode::UNAUTHORIZED.into_response(),
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(serde::Serialize)]
struct StatusResponse {
    num_docs: u64,
    num_segments: usize,
    payload: Option<String>,
}

async fn status(State(state): State<Shared>) -> Result<Json<StatusResponse>, AppError> {
    let searcher = state.reader.searcher();
    Ok(Json(StatusResponse {
        num_docs: searcher.num_docs(),
        num_segments: searcher.segment_readers().len(),
        payload: state.payload.lock().expect("payload lock").clone(),
    }))
}

#[derive(serde::Deserialize)]
struct UpsertRequest {
    entries: Vec<EntryDoc>,
    /// Committed with these entries; omitted keeps the current one.
    payload: Option<String>,
}

#[derive(serde::Deserialize)]
struct DeleteRequest {
    ids: Vec<Uuid>,
    payload: Option<String>,
}

#[derive(serde::Serialize)]
struct WriteResponse {
    written: usize,
    micros: u128,
}

async fn upsert(
    State(state): State<Shared>,
    Json(request): Json<UpsertRequest>,
) -> Result<Json<WriteResponse>, AppError> {
    let response = tokio::task::spawn_blocking(move || -> anyhow::Result<WriteResponse> {
        let started = std::time::Instant::now();
        let fields = state.fields;
        let mut writer = state.writer.lock().expect("writer lock");
        for entry in &request.entries {
            // Replaces any earlier version: deletes apply to documents added
            // before them, so this one survives.
            writer.delete_term(schema::id_term(&fields, &entry.id));
            writer.add_document(schema::to_document(&fields, entry))?;
        }
        commit(&state, &mut writer, request.payload)?;
        Ok(WriteResponse {
            written: request.entries.len(),
            micros: started.elapsed().as_micros(),
        })
    })
    .await??;
    Ok(Json(response))
}

async fn delete(
    State(state): State<Shared>,
    Json(request): Json<DeleteRequest>,
) -> Result<Json<WriteResponse>, AppError> {
    let response = tokio::task::spawn_blocking(move || -> anyhow::Result<WriteResponse> {
        let started = std::time::Instant::now();
        let mut writer = state.writer.lock().expect("writer lock");
        for id in &request.ids {
            writer.delete_term(schema::id_term(&state.fields, id));
        }
        commit(&state, &mut writer, request.payload)?;
        Ok(WriteResponse {
            written: request.ids.len(),
            micros: started.elapsed().as_micros(),
        })
    })
    .await??;
    Ok(Json(response))
}

fn commit(
    state: &AppState,
    writer: &mut IndexWriter<TantivyDocument>,
    payload: Option<String>,
) -> anyhow::Result<()> {
    let mut current = state.payload.lock().expect("payload lock");
    let payload = payload.or_else(|| current.clone());
    let mut prepared = writer.prepare_commit()?;
    if let Some(payload) = &payload {
        prepared.set_payload(payload);
    }
    prepared.commit()?;
    *current = payload;
    state.reader.reload()?;
    Ok(())
}

async fn search_handler(
    State(state): State<Shared>,
    Json(request): Json<search::SearchRequest>,
) -> Result<Json<search::SearchResponse>, AppError> {
    let response = tokio::task::spawn_blocking(move || {
        let searcher = state.reader.searcher();
        let mut analyzer = state
            .index
            .tokenizers()
            .get(ANALYZER)
            .expect("analyzer registered at startup");
        search::search(&searcher, &state.fields, &mut analyzer, &request)
    })
    .await??;
    Ok(Json(response))
}
