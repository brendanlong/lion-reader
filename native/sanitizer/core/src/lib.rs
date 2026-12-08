//! Core logic of the Lion Reader entry-HTML sanitizer.
//!
//! This crate is pure Rust (no N-API) so it can be unit-tested with plain
//! `cargo test`. The thin napi wrapper crate in the parent directory exposes
//! [`sanitize_entry_html`], [`embeds::normalize_embed`] and
//! [`absolutize::rewrite_urls`] to Node.
//!
//! The pipeline:
//!
//! 1. MathJax CHTML → MathML conversion (mathjax.rs), so equations survive
//!    sanitization. Degrades to "math stripped" on error.
//! 2. Inline-SVG extraction + sanitization (svg.rs), replacing each SVG with
//!    an opaque placeholder. Degrades to "SVG stripped" on error.
//! 3. The lol_html allow-list pass (sanitize.rs).
//! 4. SVG re-insertion.
//!
//! A rules change here needs no coordination beyond a deploy: nothing stores a
//! sanitized copy, so the next read of every entry uses the new rules (see
//! `src/server/html/CLAUDE.md`).

pub mod absolutize;
pub mod classes;
pub mod embeds;
pub mod idrefs;
pub mod limits;
pub mod mathjax;
pub mod sanitize;
pub mod scanner;
pub mod serialize;
pub mod stream;
mod stream_nesting;
pub mod svg;
pub mod urls;

/// Run the full sanitization pipeline. `warnings` collects non-fatal
/// diagnostics (e.g. unrecognized MathJax wrappers) for the caller to log.
pub fn sanitize_entry_html(html: &str, warnings: &mut Vec<String>) -> Result<String, String> {
    if html.len() > limits::MAX_INPUT_BYTES {
        return Err(format!(
            "input is {} bytes, over the {}-byte limit",
            html.len(),
            limits::MAX_INPUT_BYTES
        ));
    }
    // MathJax CHTML → MathML. A pathological input must degrade to "math
    // stripped" rather than fail the write path, so scanner/parse panics are
    // caught and the raw HTML sanitized instead.
    let transformed = match std::panic::catch_unwind(|| {
        let mut w = Vec::new();
        let out = mathjax::convert_mathjax_chtml(html, &mut w);
        (out, w)
    }) {
        Ok((out, w)) => {
            warnings.extend(w);
            out
        }
        Err(_) => {
            warnings.push("MathJax CHTML conversion panicked; sanitizing raw HTML".to_string());
            None
        }
    };
    let transformed = transformed.as_deref().unwrap_or(html);

    // Inline SVG extraction. Degrades to "SVG stripped" (the main pass drops
    // <svg>) on error.
    let extraction = match std::panic::catch_unwind(|| {
        let mut w = Vec::new();
        let out = svg::extract_inline_svg(transformed, &mut w);
        (out, w)
    }) {
        Ok((extraction, w)) => {
            warnings.extend(w);
            Some(extraction)
        }
        Err(_) => {
            warnings.push("Inline SVG extraction panicked; sanitizing without it".to_string());
            None
        }
    };
    let (body, extraction) = match &extraction {
        Some(extraction) => (extraction.html.as_str(), Some(extraction)),
        None => (transformed, None),
    };

    // The allow-list pass is the security-critical step; on any internal
    // panic it must fail CLOSED (drop the whole body) rather than risk
    // emitting partially-processed output. `catch_unwind` mirrors the
    // math/SVG stages above; a returned Err propagates to the caller as a
    // thrown JS error (never unsanitized HTML).
    let extraction = extraction.filter(|e| !e.svgs.is_empty());
    let mut seen = vec![false; extraction.map_or(0, |e| e.svgs.len())];
    let pass = std::panic::AssertUnwindSafe(|| match extraction {
        Some(extraction) => sanitize::sanitize_html_pass_observing_text(
            body,
            Some(&mut |text: &str| extraction.mark_placeholders_in(text, &mut seen)),
        ),
        None => sanitize::sanitize_html_pass(body),
    });
    let sanitized = match std::panic::catch_unwind(pass) {
        Ok(result) => result?,
        Err(_) => return Err("sanitize pass panicked".to_string()),
    };

    Ok(match extraction {
        Some(extraction) => svg::reinsert_inline_svg(&sanitized, extraction, &seen),
        None => sanitized,
    })
}

/// SPIKE: [`sanitize_entry_html`] with the streaming pass (`stream.rs`) in
/// place of the SVG extraction, the lol_html pass and the end-tag pass. Not
/// used by any read path.
pub fn sanitize_entry_html_streaming(
    html: &str,
    nesting: stream::Nesting,
    warnings: &mut Vec<String>,
) -> Result<String, String> {
    if html.len() > limits::MAX_INPUT_BYTES {
        return Err(format!(
            "input is {} bytes, over the {}-byte limit",
            html.len(),
            limits::MAX_INPUT_BYTES
        ));
    }
    let transformed = match std::panic::catch_unwind(|| {
        let mut w = Vec::new();
        let out = mathjax::convert_mathjax_chtml(html, &mut w);
        (out, w)
    }) {
        Ok((out, w)) => {
            warnings.extend(w);
            out
        }
        Err(_) => {
            warnings.push("MathJax CHTML conversion panicked; sanitizing raw HTML".to_string());
            None
        }
    };
    let transformed = transformed.as_deref().unwrap_or(html);
    std::panic::catch_unwind(|| stream::sanitize_streaming(transformed, nesting))
        .map_err(|_| "streaming sanitize pass panicked".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(html: &str) -> String {
        let mut warnings = Vec::new();
        sanitize_entry_html(html, &mut warnings).unwrap()
    }

    #[test]
    fn full_pipeline_math_svg_and_html() {
        let html = concat!(
            r#"<p onclick="x">Equation <mjx-container><mjx-math><mjx-mi><mjx-c class="mjx-c1D465"></mjx-c></mjx-mi></mjx-math></mjx-container>"#,
            r#" and diagram <svg viewBox="0 0 1 1"><circle r="1"/></svg>"#,
            r#"<script>alert(1)</script></p>"#
        );
        let out = run(html);
        assert!(out.contains("<mi>𝑥</mi>"), "{out}");
        assert!(out.contains(r#"viewBox="0 0 1 1""#), "{out}");
        assert!(!out.contains("script"), "{out}");
        assert!(!out.contains("onclick"), "{out}");
    }

    #[test]
    fn source_classes_cannot_style_entries_with_app_utilities() {
        // An X post's media link: our Tailwind turned it into an overlay that
        // swallowed every click in the reader.
        assert_eq!(
            run(r#"<a class="absolute inset-0 z-10" href="https://x.com/p">m</a>"#),
            r#"<a href="https://x.com/p" target="_blank" rel="noopener noreferrer">m</a>"#
        );
        assert_eq!(
            run("<div class=\"fixed footnote-content\tkatex-html opacity-0\">x</div>"),
            r#"<div class="footnote-content katex-html">x</div>"#
        );
        // Only the first copy counts in a browser; no copy may keep its raw value.
        assert_eq!(
            run(r#"<p class="hidden katex-html" class="fixed footnote-content">x</p>"#),
            r#"<p class="katex-html">x</p>"#
        );
        let out = run(r#"<svg class="fixed inset-0"><circle class="hidden" r="1"/></svg>"#);
        assert!(!out.contains("class"), "{out}");
    }

    #[test]
    fn placeholder_cannot_be_forged() {
        // A feed guessing the placeholder shape gets inert text, never SVG.
        let out = run("<p>inlineph00000000000000000000000000inlineph0000000000000000000000000</p>");
        assert!(out.starts_with("<p>inlineph"), "{out}");
    }

    #[test]
    fn empty_input() {
        assert_eq!(run(""), "");
    }

    #[test]
    fn pathologically_nested_input_degrades_instead_of_crashing() {
        // The tree-building passes recurse per nesting level, so without a
        // depth cap this input overflows the stack — which is not an unwind,
        // so the catch_unwind guards above never see it and the whole process
        // dies. Sanitization is per-read, so one such stored entry would
        // crash the server on every read of it.
        for html in [
            format!(
                "<svg>{}x{}</svg>",
                "<g>".repeat(20_000),
                "</g>".repeat(20_000)
            ),
            format!(
                "<mjx-container><mjx-math>{}x{}</mjx-math></mjx-container>",
                "<mjx-mrow>".repeat(20_000),
                "</mjx-mrow>".repeat(20_000)
            ),
        ] {
            let mut warnings = Vec::new();
            let out = sanitize_entry_html(&html, &mut warnings).expect("must not fail");
            // Degraded, not crashed: the markup is gone, the text survives,
            // and the degradation is reported.
            assert!(
                !out.contains('<'),
                "no markup should survive: {}",
                &out[..out.len().min(80)]
            );
            assert!(out.contains('x'), "text content should survive");
            assert_eq!(warnings.len(), 1, "{warnings:?}");
            assert!(warnings[0].contains("nested deeper"), "{warnings:?}");
        }
    }

    #[test]
    fn input_over_the_size_limit_fails_closed() {
        let at_limit = "a".repeat(limits::MAX_INPUT_BYTES);
        assert_eq!(run(&at_limit).len(), limits::MAX_INPUT_BYTES);
        let over = format!("{at_limit}a");
        assert!(sanitize_entry_html(&over, &mut Vec::new()).is_err());
    }

    #[test]
    fn many_small_svgs_sanitize_in_linear_time() {
        // A per-SVG rescan of the body takes about a minute here; a linear
        // pipeline takes under a second unoptimized. Loose for a loaded CI box.
        let html = "<svg><g/></svg>".repeat(30_000);
        let start = std::time::Instant::now();
        let out = run(&html);
        assert_eq!(out.matches("<svg>").count(), 30_000);
        let elapsed = start.elapsed();
        assert!(elapsed.as_secs() < 10, "took {elapsed:?}");
    }

    #[test]
    fn svg_with_many_attributes_sanitizes_in_linear_time() {
        // html5ever checked each attribute against every earlier one on the
        // tag: ~25 s here. Linear is well under a second; loose for CI.
        let attrs: String = (0..200_000).map(|i| format!(" a{i}=\"1\"")).collect();
        let html = format!("<svg><g{attrs}/></svg>");
        let start = std::time::Instant::now();
        run(&html);
        let elapsed = start.elapsed();
        assert!(elapsed.as_secs() < 5, "took {elapsed:?}");
    }

    #[test]
    fn html_and_svg_passes_namespace_ids_consistently() {
        // The HTML and SVG passes prefix independently (SVG is extracted, run
        // through its own allow-list, then spliced back), so an HTML link to an
        // id defined *inside* an SVG only resolves if both agree.
        let out =
            run("<a href=\"#chart\">see chart</a><svg><title id=\"chart\">Chart</title></svg>");
        assert!(out.contains("href=\"#uc-chart\""), "{out}");
        assert!(out.contains("id=\"uc-chart\""), "{out}");
    }
}
