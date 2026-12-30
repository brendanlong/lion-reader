//! Core logic of the Lion Reader entry-HTML sanitizer.
//!
//! This crate is pure Rust (no N-API) so it can be unit-tested with plain
//! `cargo test`. The thin napi wrapper crate in the parent directory exposes
//! [`sanitize_entry_html`], [`embeds::normalize_embed`] and
//! [`absolutize::rewrite_urls`] to Node.
//!
//! Sanitizing is one streaming pass (`sanitize.rs`), which also converts
//! MathJax CHTML (`mathjax.rs`) and images of TeX (`math_images.rs`) to MathML
//! on the way through. A rules change here needs no coordination beyond a
//! deploy: nothing stores a sanitized copy, so the next read of every entry
//! uses the new rules (see `src/server/html/CLAUDE.md`).

pub mod absolutize;
mod allowlist;
pub mod classes;
pub mod embeds;
pub mod idrefs;
pub mod limits;
mod math_images;
mod mathjax;
mod nesting;
mod sanitize;
pub mod urls;

/// Sanitize untrusted entry HTML. `warnings` collects non-fatal diagnostics
/// (MathJax drift) for the caller to log. Fails only for input over
/// [`limits::MAX_INPUT_BYTES`], or if the pass panics; either way there is no
/// partial output, so the caller serves no body.
pub fn sanitize_entry_html(html: &str, warnings: &mut Vec<String>) -> Result<String, String> {
    if html.len() > limits::MAX_INPUT_BYTES {
        return Err(format!(
            "input is {} bytes, over the {}-byte limit",
            html.len(),
            limits::MAX_INPUT_BYTES
        ));
    }
    let mut pass_warnings = Vec::new();
    let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        sanitize::sanitize(html, &mut pass_warnings)
    }))
    .map_err(|_| "sanitize pass panicked".to_string())?;
    warnings.extend(pass_warnings);
    Ok(out)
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
    fn empty_input() {
        assert_eq!(run(""), "");
    }

    #[test]
    fn pathologically_nested_input_degrades_instead_of_crashing() {
        // A recursive walk this deep would overflow the stack, which is not an
        // unwind: catch_unwind never sees it and the process dies, on every
        // read of the entry. The pass caps its stack instead, and the MathJax
        // converter (which recurses) keeps only the text of a deep container.
        let svg = format!(
            "<svg>{}x{}</svg>",
            "<g>".repeat(20_000),
            "</g>".repeat(20_000)
        );
        let out = run(&svg);
        assert_eq!(out.matches("<g>").count(), limits::MAX_DOM_DEPTH - 1);
        assert!(out.contains('x'));
        let mathjax = format!(
            "<mjx-container><mjx-math>{}x{}</mjx-math></mjx-container>",
            "<mjx-mrow>".repeat(20_000),
            "</mjx-mrow>".repeat(20_000)
        );
        let mut warnings = Vec::new();
        assert_eq!(sanitize_entry_html(&mathjax, &mut warnings).unwrap(), "x");
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("nested deeper"), "{warnings:?}");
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
    fn html_and_svg_namespace_ids_consistently() {
        // An HTML link to an id defined inside an SVG resolves only if both
        // are namespaced alike.
        let out =
            run("<a href=\"#chart\">see chart</a><svg><title id=\"chart\">Chart</title></svg>");
        assert!(out.contains("href=\"#uc-chart\""), "{out}");
        assert!(out.contains("id=\"uc-chart\""), "{out}");
    }
}
