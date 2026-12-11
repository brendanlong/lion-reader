//! N-API bindings for article extraction. The algorithm is the `dom_smoothie`
//! crate — a Rust port of Mozilla Readability that stays synced with upstream —
//! so this crate only maps options and results across the boundary.
//!
//! Extraction policy (which options to use, minimum-length gates, URL
//! absolutization) lives in TypeScript (`src/server/feed/content-cleaner.ts`);
//! this module is a thin engine.

#[macro_use]
extern crate napi_derive;

mod parse_guard;

use dom_smoothie::{Config, Readability};
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Status, Task};
use parse_guard::{parse_is_pathological, MAX_DOM_DEPTH};

#[napi(object)]
pub struct ExtractOptions {
    /// Keep all classes on extracted elements (Mozilla `keepClasses`).
    pub keep_classes: Option<bool>,
    /// Character threshold for content detection (Mozilla `charThreshold`).
    pub char_threshold: Option<u32>,
    /// Remove blocks whose text is mostly links (default true).
    pub clean_link_dense: Option<bool>,
}

#[napi(object)]
pub struct ExtractedArticle {
    /// The extracted article HTML.
    pub content: String,
    /// Plain text of the extracted article.
    pub text_content: String,
    /// The page's own description (meta tags or JSON-LD), when it has one.
    pub excerpt: Option<String>,
    /// Extracted title ("" when none was found, matching readability.js).
    pub title: String,
    /// Author byline, when one was found.
    pub byline: Option<String>,
}

fn build_config(options: Option<&ExtractOptions>) -> Config {
    let mut cfg = Config::default();
    if let Some(options) = options {
        if let Some(keep_classes) = options.keep_classes {
            cfg.keep_classes = keep_classes;
        }
        if let Some(char_threshold) = options.char_threshold {
            cfg.char_threshold = char_threshold as usize;
        }
        if let Some(clean_link_dense) = options.clean_link_dense {
            cfg.clean_link_dense = clean_link_dense;
        }
    }
    cfg
}

/// Iterative max-depth walk over the parsed document (recursion here would
/// hit the same stack problem we're guarding against). [`parse_guard::parse_is_pathological`]
/// already bounded the parse; this sees the finished tree, which the tree
/// builder's reparenting can leave deeper than that check recorded.
fn exceeds_max_depth(reader: &Readability) -> bool {
    let mut stack: Vec<(_, usize)> = vec![(reader.doc.root(), 1)];
    while let Some((node, depth)) = stack.pop() {
        if depth > MAX_DOM_DEPTH {
            return true;
        }
        if let Some(child) = node.first_child() {
            stack.push((child, depth + 1));
        }
        if let Some(sibling) = node.next_sibling() {
            stack.push((sibling, depth));
        }
    }
    false
}

fn run_extract(html: &str, options: Option<&ExtractOptions>) -> Result<Option<ExtractedArticle>> {
    // A panic inside the extractor (dom_smoothie has a
    // partial_cmp().unwrap() on f32 scores) would otherwise unwind
    // across the N-API boundary and abort the whole Node process; treat it
    // as an ordinary extraction failure instead.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        extract_inner(html, options)
    }))
    .unwrap_or(Ok(None))
}

fn extract_inner(html: &str, options: Option<&ExtractOptions>) -> Result<Option<ExtractedArticle>> {
    // No document URL: relative-URL resolution (including <base href>) is done
    // by the caller's absolutizeUrls post-pass, so URL policy stays in one
    // place.
    if parse_is_pathological(html) {
        return Ok(None);
    }
    let mut reader = Readability::new(html, None, Some(build_config(options))).map_err(|e| {
        Error::new(
            Status::GenericFailure,
            format!("readability init failed: {e}"),
        )
    })?;
    if exceeds_max_depth(&reader) {
        return Ok(None);
    }
    // Without a description, dom_smoothie falls back to the first paragraph's
    // raw text; callers summarize the article HTML themselves instead, so only
    // pass through a description the page actually declared. This repeats the
    // metadata pass `parse()` makes (with JSON-LD, which our config leaves on),
    // since `Article` doesn't say where its excerpt came from.
    let has_description = reader
        .get_article_metadata(reader.parse_json_ld())
        .excerpt
        .is_some();
    match reader.parse() {
        Ok(article) => Ok(Some(ExtractedArticle {
            content: article.content.to_string(),
            text_content: article.text_content.to_string(),
            excerpt: article.excerpt.filter(|_| has_description),
            title: article.title,
            byline: article.byline,
        })),
        // Extraction failure (no main content found) is an expected outcome,
        // not an error: the caller falls back to the unclean content.
        Err(_) => Ok(None),
    }
}

/// Extracts the main article content from HTML (synchronous; ~3ms per 200KB).
#[napi]
pub fn extract_article(
    html: String,
    options: Option<ExtractOptions>,
) -> Result<Option<ExtractedArticle>> {
    run_extract(&html, options.as_ref())
}

pub struct ExtractJob {
    html: String,
    options: Option<ExtractOptions>,
}

impl Task for ExtractJob {
    type Output = Option<ExtractedArticle>;
    type JsValue = Option<ExtractedArticle>;

    fn compute(&mut self) -> Result<Self::Output> {
        run_extract(&self.html, self.options.as_ref())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Async form of `extractArticle`: runs on the libuv thread pool so large
/// pages never block the event loop.
#[napi(ts_return_type = "Promise<ExtractedArticle | null>")]
pub fn extract_article_async(
    html: String,
    options: Option<ExtractOptions>,
) -> AsyncTask<ExtractJob> {
    AsyncTask::new(ExtractJob { html, options })
}
