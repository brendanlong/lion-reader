//! URL-scheme validation for attribute values.
//!
//! Values are checked the way a browser will interpret them: HTML
//! entity-decoded first (`java&#115;cript:` decodes before the URL parser
//! sees it), then with ASCII control characters and spaces stripped for the
//! scheme sniff (`java\tscript:` — browsers strip tab/newline inside URLs).
//! The check is allow-list shaped, so anything ambiguous fails closed.

use std::borrow::Cow;
use std::cell::RefCell;

use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagToken, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};

/// Decode a raw attribute value exactly as a browser does, by running it
/// through html5ever's spec tokenizer. A general-purpose entity decoder isn't
/// enough: any reference it leaves undecoded that a browser decodes lets a
/// scheme past the check. html-escape kept `&#106avascript:` (no `;`) and,
/// from 0.2.15, `&#1;javascript:` (a C0 control the URL parser strips).
pub fn decode_attr(value: &str) -> Cow<'_, str> {
    // Only character references, NUL (→ U+FFFD) and CR (→ LF) change a value.
    if !value.contains(['&', '\0', '\r']) {
        return Cow::Borrowed(value);
    }
    // Re-quote the raw value with a quote it doesn't contain; a source value
    // never contains its own closing quote, and an unquoted one decodes the
    // same way as a quoted one. Only a value from an unquoted source can hold
    // both: then `"` becomes `&#34;`, which ends a reference match the same
    // way (neither is `=` nor alphanumeric), so the decoded value is unchanged.
    let (quote, body) = if !value.contains('"') {
        ('"', Cow::Borrowed(value))
    } else if !value.contains('\'') {
        ('\'', Cow::Borrowed(value))
    } else {
        ('"', Cow::Owned(value.replace('"', "&#34;")))
    };
    let mut input = String::with_capacity(body.len() + 8);
    input.push_str("<a v=");
    input.push(quote);
    input.push_str(&body);
    input.push(quote);
    input.push('>');

    let tokenizer = Tokenizer::new(AttrSink::default(), TokenizerOpts::default());
    let queue = BufferQueue::default();
    queue.push_back(StrTendril::from(input));
    let _ = tokenizer.feed(&queue);
    tokenizer.end();
    let decoded = tokenizer.sink.value.take();
    Cow::Owned(decoded.unwrap_or_default())
}

#[derive(Default)]
struct AttrSink {
    value: RefCell<Option<String>>,
}

impl TokenSink for AttrSink {
    type Handle = ();

    fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
        if let TagToken(Tag { attrs, .. }) = token {
            if let Some(attr) = attrs.into_iter().next() {
                self.value.replace(Some(attr.value.to_string()));
            }
        }
        TokenSinkResult::Continue
    }
}

/// The URL scheme of a (decoded) value, lowercased — or None when it has
/// none (relative path, `#fragment`, or protocol-relative `//host`).
pub fn url_scheme(decoded: &str) -> Option<String> {
    let cleaned: String = decoded
        .chars()
        .filter(|c| !matches!(c, '\u{0000}'..='\u{0020}'))
        .collect::<String>()
        .to_ascii_lowercase();
    let mut chars = cleaned.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    let mut scheme = String::new();
    scheme.push(first);
    for c in chars {
        if c == ':' {
            return Some(scheme);
        }
        if c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-') {
            scheme.push(c);
        } else {
            return None;
        }
    }
    None
}

/// Whether a decoded `<a>` href leaves the page, so it gets our forced
/// `target="_blank" rel="noopener noreferrer"`: an http(s) scheme, or none but
/// a host (`//host`, and `/\host` or `\\host`, since browsers read `\` as `/`
/// in http(s) URLs).
pub fn is_external_link(decoded: &str) -> bool {
    match url_scheme(decoded) {
        Some(scheme) => scheme == "http" || scheme == "https",
        None => {
            let mut chars = decoded
                .chars()
                .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
                .skip_while(|c| matches!(c, '\u{0000}'..='\u{0020}'));
            matches!(
                (chars.next(), chars.next()),
                (Some('/' | '\\'), Some('/' | '\\'))
            )
        }
    }
}

/// Whether a decoded URL value is allowed: no scheme (relative /
/// protocol-relative), or one of `schemes`.
pub fn is_url_allowed(decoded: &str, schemes: &[&str]) -> bool {
    match url_scheme(decoded) {
        None => true,
        Some(scheme) => schemes.contains(&scheme.as_str()),
    }
}

/// Whether a `data:` value declares an `image/` MIME type — the only `data:`
/// form we ever allow as an image source. `data:image/svg+xml` is included on
/// purpose: an SVG loaded through `<img>`/`<image>`/`srcset` is a *passive*
/// image context (no script execution, no external subresource loads), so it
/// is safe to render, whereas `data:text/html` / `data:application/*` are not
/// images and must never reach an image sink. The value is normalized the same
/// way `url_scheme` sees it (control/space stripped, lowercased) so obfuscated
/// prefixes like `data:\timage/...` can't slip past.
pub fn is_data_image(decoded: &str) -> bool {
    let cleaned: String = decoded
        .chars()
        .filter(|c| !matches!(c, '\u{0000}'..='\u{0020}'))
        .collect::<String>()
        .to_ascii_lowercase();
    cleaned.starts_with("data:image/")
}

/// Image-source URL check: like [`is_url_allowed`], but a `data:` URL is
/// additionally required to be an `image/` MIME type (see [`is_data_image`]).
/// Use this for every attribute whose value the browser loads as an image
/// (`img`/`source` `src`, `srcset` candidates, SVG `<image>` href).
pub fn is_image_url_allowed(decoded: &str, schemes: &[&str]) -> bool {
    match url_scheme(decoded) {
        None => true,
        Some(scheme) => {
            if !schemes.contains(&scheme.as_str()) {
                return false;
            }
            if scheme == "data" {
                return is_data_image(decoded);
            }
            true
        }
    }
}

/// One srcset candidate: its URL and its descriptors (`"1x"`, `"480w"`, or
/// empty), both borrowed from the srcset.
pub struct SrcsetCandidate<'a> {
    pub url: &'a str,
    pub descriptors: &'a str,
}

/// Splits a srcset into candidates as browsers do (the HTML spec's "parse a
/// srcset attribute"): the sanitizer must check every URL a browser would
/// fetch, and a heuristic split can hide one inside another. Candidates whose
/// descriptors a browser would reject are kept, so callers check more URLs,
/// never fewer. A URL is a run of non-ASCII-whitespace (Rust's
/// `is_ascii_whitespace` is the spec's set), so commas inside it stay
/// (Cloudinary's `f_auto,q_auto`) unless they end it.
pub fn split_srcset(srcset: &str) -> Vec<SrcsetCandidate<'_>> {
    let bytes = srcset.as_bytes();
    let mut candidates = Vec::new();
    let mut pos = 0;
    loop {
        while pos < bytes.len() && (bytes[pos].is_ascii_whitespace() || bytes[pos] == b',') {
            pos += 1;
        }
        if pos == bytes.len() {
            return candidates;
        }
        let url_start = pos;
        while pos < bytes.len() && !bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        let url = &srcset[url_start..pos];
        let trimmed = url.trim_end_matches(',');
        if trimmed.len() < url.len() {
            candidates.push(SrcsetCandidate {
                url: trimmed,
                descriptors: "",
            });
            continue;
        }
        let descriptors_start = pos;
        let mut in_parens = false;
        while pos < bytes.len() {
            match bytes[pos] {
                b'(' => in_parens = true,
                b')' => in_parens = false,
                b',' if !in_parens => break,
                _ => {}
            }
            pos += 1;
        }
        candidates.push(SrcsetCandidate {
            url,
            descriptors: srcset[descriptors_start..pos]
                .trim_matches(|c: char| c.is_ascii_whitespace()),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srcset_splits_like_browsers() {
        let split = |srcset| -> Vec<(&str, &str)> {
            split_srcset(srcset)
                .iter()
                .map(|c| (c.url, c.descriptors))
                .collect()
        };
        assert_eq!(
            split(" a.jpg 1x,b.jpg ,, f_auto,q_auto/c.jpg 480w , /d.jpg ,,e (x, y) 2x,f"),
            [
                ("a.jpg", "1x"),
                ("b.jpg", ""),
                ("f_auto,q_auto/c.jpg", "480w"),
                ("/d.jpg", ""),
                ("e", "(x, y) 2x"),
                ("f", ""),
            ]
        );
        // U+0085 isn't ASCII whitespace, so it's part of the URL.
        assert_eq!(split("a\u{85}2x, b"), [("a\u{85}2x", ""), ("b", "")]);
        // A trailing comma ends the candidate, so what follows is a new URL.
        assert_eq!(split("a, 1x"), [("a", ""), ("1x", "")]);
        assert!(split(" , ,").is_empty());
    }

    #[test]
    fn detects_schemes_through_obfuscation() {
        assert_eq!(
            url_scheme("javascript:alert(1)").as_deref(),
            Some("javascript")
        );
        assert_eq!(
            url_scheme("JAVASCRIPT:alert(1)").as_deref(),
            Some("javascript")
        );
        assert_eq!(
            url_scheme("java\tscript:alert(1)").as_deref(),
            Some("javascript")
        );
        assert_eq!(
            url_scheme("  javascript:alert(1)").as_deref(),
            Some("javascript")
        );
        assert_eq!(
            url_scheme(&decode_attr("java&#115;cript:alert(1)")).as_deref(),
            Some("javascript")
        );
    }

    #[test]
    fn decodes_attribute_values_as_a_browser_does() {
        for (raw, decoded) in [
            ("a&amp;b", "a&b"),
            ("&#1;&#x1F;&#9;", "\u{1}\u{1f}\t"),
            // Invalid code points become U+FFFD; a sign is not a number.
            ("&#0;&#xD800;&#x110000;", "\u{FFFD}\u{FFFD}\u{FFFD}"),
            ("&#+106;", "&#+106;"),
            // Windows-1252 remapping of C1 references.
            ("&#128;", "€"),
            // Legacy named references decode without `;`, except where an
            // attribute continues them with `=` or an alphanumeric.
            ("?a=1&copy;&lt&ltx&lt=", "?a=1©<&ltx&lt="),
            ("&bogus;", "&bogus;"),
            // Quotes of either kind pass through, and end a reference.
            (r#"a"&quot"b'"#, r#"a"""b'"#),
            (r#"&#106"&amp""#, r#"j"&""#),
            (r#"&#106"&amp'"#, r#"j"&'"#),
            ("nul\0\r\n", "nul\u{FFFD}\n"),
            ("plain", "plain"),
        ] {
            assert_eq!(decode_attr(raw), decoded, "{raw}");
        }
    }

    #[test]
    fn external_links_are_the_ones_that_leave_the_page() {
        for href in [
            "https://e.com",
            "HTTP://e.com",
            "https:e.com",
            "h\tttps://e.com",
            "//e.com",
            "/\\e.com",
            "\\\\e.com",
            " \t//e.com",
        ] {
            assert!(is_external_link(href), "{href:?}");
        }
        for href in ["/local", "#frag", "mailto:a@b", "a/b", "/./x", ""] {
            assert!(!is_external_link(href), "{href:?}");
        }
    }

    #[test]
    fn relative_and_protocol_relative_have_no_scheme() {
        assert_eq!(url_scheme("/path"), None);
        assert_eq!(url_scheme("#frag"), None);
        assert_eq!(url_scheme("//example.com/x"), None);
        assert_eq!(url_scheme("path/with:colon"), None); // '/' before ':'
    }

    #[test]
    fn allow_list_semantics() {
        assert!(is_url_allowed("https://x.com", &["http", "https"]));
        assert!(is_url_allowed("/relative", &["http", "https"]));
        assert!(!is_url_allowed("javascript:x", &["http", "https"]));
        assert!(!is_url_allowed("data:text/html,x", &["http", "https"]));
        assert!(is_url_allowed(
            "data:image/png;base64,x",
            &["http", "https", "data"]
        ));
    }

    #[test]
    fn data_image_mime_gate() {
        // Only image/* data URLs count as images.
        assert!(is_data_image("data:image/png;base64,AAA="));
        assert!(is_data_image("data:image/svg+xml,<svg></svg>"));
        assert!(is_data_image("DATA:IMAGE/PNG;base64,AAA="));
        assert!(is_data_image("data:\timage/png;base64,AAA="));
        assert!(!is_data_image("data:text/html,<script>"));
        assert!(!is_data_image("data:application/javascript,x"));
        assert!(!is_data_image("data:,plain"));
    }

    #[test]
    fn image_url_allow_gates_data_by_mime() {
        let schemes = &["http", "https", "data"];
        assert!(is_image_url_allowed("https://x.com/a.png", schemes));
        assert!(is_image_url_allowed("/relative.png", schemes));
        assert!(is_image_url_allowed("data:image/png;base64,AAA=", schemes));
        assert!(is_image_url_allowed("data:image/svg+xml,<svg/>", schemes));
        // data: with a non-image MIME is rejected even though `data` is listed.
        assert!(!is_image_url_allowed("data:text/html,<script>", schemes));
        assert!(!is_image_url_allowed("data:application/pdf,x", schemes));
        // Non-listed schemes still rejected.
        assert!(!is_image_url_allowed("javascript:x", schemes));
    }
}
