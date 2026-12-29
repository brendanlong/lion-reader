//! Lion Reader's full-text search service (README.md).
//!
//! Configuration (environment):
//! - `SEARCH_INDEX_DIR`: index directory, created if missing.
//! - `SEARCH_SERVICE_TOKEN`: shared secret; every route but `/health` needs
//!   `Authorization: Bearer <token>`.
//! - `SEARCH_LISTEN`: address to bind (default `127.0.0.1:7700`); a host name
//!   such as `fly-local-6pn` is resolved.

mod schema;
mod search;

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

/// The largest request: an upsert batch of entry bodies (up to 300,000
/// characters each). The sync client batches to stay under it; the service
/// runs in 512 MB, and a request is held twice (raw and parsed).
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

/// The indexing memory budget, split across Tantivy's writer threads.
const WRITER_HEAP_BYTES: usize = 64 * 1024 * 1024;

struct AppState {
    index: Index,
    fields: Fields,
    reader: IndexReader,
    writer: Mutex<IndexWriter<TantivyDocument>>,
    /// The client's sync cursor, committed with the documents it covers so a
    /// crash can't leave the index ahead of or behind it.
    payload: Mutex<Option<String>>,
    token: String,
}

type Shared = Arc<AppState>;

struct AppError(StatusCode, anyhow::Error);

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        eprintln!("error: {:#}", self.1);
        (self.0, self.1.to_string()).into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for AppError {
    fn from(err: E) -> Self {
        let err = err.into();
        let status = if err.is::<PayloadConflict>() {
            StatusCode::CONFLICT
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        };
        AppError(status, err)
    }
}

/// A write's `expected_payload` isn't the index's current payload: the index
/// was replaced, or another writer moved the cursor, since the caller read it.
#[derive(Debug)]
struct PayloadConflict;

impl std::fmt::Display for PayloadConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("expected_payload is not the current payload")
    }
}

impl std::error::Error for PayloadConflict {}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let dir = std::env::var("SEARCH_INDEX_DIR")?;
    let token = std::env::var("SEARCH_SERVICE_TOKEN")
        .map_err(|_| anyhow::anyhow!("SEARCH_SERVICE_TOKEN must be set"))?;
    anyhow::ensure!(
        token.len() >= 32,
        "SEARCH_SERVICE_TOKEN must be at least 32 characters"
    );
    let listen = std::env::var("SEARCH_LISTEN").unwrap_or_else(|_| "127.0.0.1:7700".into());

    std::fs::create_dir_all(&dir)?;
    let (schema, fields) = schema::build_schema();
    // Queries touch scattered pages (skip lists, posting blocks, fieldnorms,
    // fast-field values), so readahead on each fault mostly reads bytes nobody
    // uses: with 8 MB readahead it multiplied a cold query's reads 25x.
    let directory = MmapDirectory::open_with_madvice(&dir, Advice::Random)?;
    let index = Index::open_or_create(directory, schema)?;
    index.tokenizers().register(ANALYZER, schema::analyzer());
    let reader = index
        .reader_builder()
        .reload_policy(ReloadPolicy::Manual)
        .try_into()?;
    let writer = index.writer(WRITER_HEAP_BYTES)?;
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

    let listener = tokio::net::TcpListener::bind(&listen).await?;
    eprintln!("search service listening on {}", listener.local_addr()?);
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

/// SIGINT (Fly's default kill signal, and Ctrl-C) or SIGTERM. Every write
/// commits before it responds, so there's nothing to flush.
async fn shutdown_signal() {
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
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

/// A write's payload change: it commits only if the index's payload is still
/// `expected_payload` (null for an index never written), so a writer whose
/// cursor describes an older index state can't overwrite a newer one.
#[derive(serde::Deserialize)]
struct PayloadUpdate {
    expected_payload: Option<String>,
    payload: String,
}

#[derive(serde::Deserialize)]
struct UpsertRequest {
    entries: Vec<EntryDoc>,
    #[serde(flatten)]
    payload: PayloadUpdate,
}

#[derive(serde::Deserialize)]
struct DeleteRequest {
    ids: Vec<Uuid>,
    #[serde(flatten)]
    payload: PayloadUpdate,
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
        write_and_commit(&state, request.payload, |writer, fields| {
            for entry in &request.entries {
                // Replaces any earlier version: deletes apply to documents
                // added before them, so this one survives.
                writer.delete_term(schema::id_term(fields, &entry.id));
                writer.add_document(schema::to_document(fields, entry))?;
            }
            Ok(())
        })?;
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
        write_and_commit(&state, request.payload, |writer, fields| {
            for id in &request.ids {
                writer.delete_term(schema::id_term(fields, id));
            }
            Ok(())
        })?;
        Ok(WriteResponse {
            written: request.ids.len(),
            micros: started.elapsed().as_micros(),
        })
    })
    .await??;
    Ok(Json(response))
}

/// Stages `write` and commits it with the new payload, or fails with
/// [`PayloadConflict`]. A failed write, or a panic in an earlier one, has its
/// staged operations rolled back, so a later commit carries only its own.
fn write_and_commit(
    state: &AppState,
    update: PayloadUpdate,
    write: impl FnOnce(&mut IndexWriter<TantivyDocument>, &Fields) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let mut writer = match state.writer.lock() {
        Ok(writer) => writer,
        Err(poisoned) => {
            let mut writer = poisoned.into_inner();
            writer.rollback()?;
            state.writer.clear_poison();
            writer
        }
    };
    // The writer lock orders writes, so the payload lock is held only to read
    // or swap the value, never across the commit.
    if *state.payload.lock().expect("payload lock") != update.expected_payload {
        return Err(PayloadConflict.into());
    }
    let result = write(&mut writer, &state.fields).and_then(|()| {
        let mut prepared = writer.prepare_commit()?;
        prepared.set_payload(&update.payload);
        prepared.commit()?;
        *state.payload.lock().expect("payload lock") = Some(update.payload);
        state.reader.reload()?;
        Ok(())
    });
    if result.is_err() {
        writer.rollback()?;
    }
    result
}

async fn search_handler(
    State(state): State<Shared>,
    Json(request): Json<search::SearchRequest>,
) -> Result<Json<search::SearchResponse>, AppError> {
    if request
        .offset
        .checked_add(request.limit)
        .is_none_or(|window| window > search::MAX_RESULTS)
    {
        return Err(AppError(
            StatusCode::BAD_REQUEST,
            anyhow::anyhow!("offset + limit must be at most {}", search::MAX_RESULTS),
        ));
    }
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
