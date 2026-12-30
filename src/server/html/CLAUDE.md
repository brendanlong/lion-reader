# HTML Sanitization (`src/server/html/`)

**Security-critical**: the sanitizer is the primary XSS defense for entry bodies and AI summaries, which render via `dangerouslySetInnerHTML` (SECURITY.md §1). The sanitizer is the native crate `native/sanitizer/` (one streaming pass, `core/src/sanitize.rs`), wrapped by `sanitize.ts`; `sanitize-entry.ts` is the read-path entry point.

## Where sanitization happens

- **On every read, in the services layer.** Entries store only raw content (`entries.content_*` / `full_content_cleaned`); every full-entry read in `services/entry-reads.ts` (one select, `toFullEntry`/`toEntryFull`), the saved-article reads (`saved.ts`), `full-content.ts` and `summarization.ts` funnel through `sanitizeEntryContentPair` or `sanitizeEntryHtml[Async]`. Fetch, WebSub and email ingest store raw and sanitize nothing.
- **Never add a client-side sanitizer, and never persist sanitized output** — except AI summaries, which are stored sanitized and still re-sanitized on read.
- There is deliberately **no sanitizer version constant**: a rules change takes effect on the next read after a deploy. Don't reintroduce one without a consumer that compares it.
- Request paths use the async forms (libuv thread pool above ~10 KB; `getEntries` bounds its concurrency); background jobs use the sync forms. Readability (`cleanContent[Async]`) and Markdown follow the same split.

## Rules for the native crate

Every allow-list or transform change needs a security review, and the property tests are the bar (`sanitizer-properties.test.ts`, and `pipeline_output_parses_to_allow_listed_markup_only` in the crate): examples are what missed past bypasses.

**A sanitizer difference matters only if it deletes user-visible content or opens a security hole.** Output that differs in text but renders the same (escaping, a dropped comment, a second pass that rewrites bytes but not what a reader sees) is fine; don't add complexity for it.

- **Never pass input bytes through.** The pass (`core/src/sanitize.rs`) writes every kept token from parsed values, so its output tokenizes as written whatever state a browser is in. Never emit a comment, CDATA, raw-text content, or an attribute name outside `[A-Za-z0-9._:-]`; escape `& < >` in text and `& " < >` in attribute values. The module doc says why each matters. Markup an API client appends to the output must not become part of a tag, an attribute or an element's raw text.
- **Every element and attribute must be safe in every namespace** (`core/src/allowlist.rs`): the pass's idea of where it is (`nesting.rs`) decides fidelity, never safety. Check a URL attribute on every element that carries it, and namespace `name` like `id`.
- **Raw-text and RCDATA elements (`title`/`xmp`/`noscript`/…) go in `DROP_WITH_CONTENT`**, never the unwrap path: their content is markup in the input.
- **Never refuse input to avoid a hard case**: unwrap past `MAX_DOM_DEPTH` instead. The only refusal is input over `MAX_INPUT_BYTES` (or a panic); `sanitize.ts` then returns `null` (no body) and logs length + SHA-256, never the body.
- **Any recursive walk over parsed content goes behind the `MAX_DOM_DEPTH` check** (`core/src/limits.rs`), which must stay iterative: a stack overflow kills the process on every read of that entry and `catch_unwind` can't catch it.
- **Every stage stays linear in the input** (`limits.rs` says why), including the nesting rules (their per-frame caches) and the MathML transforms (MathML rendered from TeX can't start another transform, and `native/tex` refuses macro definitions, the one way TeX expands past a constant factor). Shapes that crash go in `pipeline_survives_deep_and_repeated_markup`, which fuzzes in a child process so an overflow is reported, not fatal; shapes that are slow go in `parser-scaling.timing.test.ts`.
- **Id namespacing** (`core/src/idrefs.rs`, #1425): an id may be renamed only if every reference to it is renamed in the same pass, so adding an id-referencing attribute to any allow-list means adding it to `idrefs.rs`.
- **`class` is allow-listed by exact name** (`core/src/classes.rs`), never by pattern: a source class otherwise picks up the app's Tailwind utilities.
- **Iframe embeds** (`core/src/embeds.rs`) are the only copy of the provider rules (#1541); TS code that synthesizes an embed reads them through the exported `normalizeEmbed` (see `youtube-embed.ts`), and a unit test round-trips the synthesized embeds through the sanitizer.

Tests: `pnpm test:native` for the crate; TS pipeline tests in `tests/unit/` (`sanitize-entry-html`, `sanitizer-properties`, `mathjax-chtml`, `sanitize-svg`, `embed-providers`). Benchmarks: `scripts/bench-sanitize.mts`, and `scripts/bench-absolutize.mts` for the write-time URL pass.
