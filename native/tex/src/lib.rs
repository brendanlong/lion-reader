//! TeX → MathML for attacker-controlled TeX: Markdown's `$…$` spans and the
//! TeX that forum feeds ship in their math-image URLs (the sanitizer).
//! pulldown-latex does the rendering; this crate is the guarding around it.

use std::convert::Infallible;

use pulldown_latex::config::{DisplayMode, RenderConfig};
use pulldown_latex::event::{Content, Event};
use pulldown_latex::{push_mathml, Parser, Storage};

/// Maximum group nesting depth of a single TeX expression.
///
/// pulldown-latex is **quadratic in nesting depth** — measured on
/// `$$\frac{1}{\frac{1}{…}}$$`, depth 1k/2k/4k/8k/16k costs 17/66/268/1060/4351
/// ms — and no output budget can stop it, because the cost is paid inside one
/// `push_mathml` call that produces a *small* result. A 1 MB expression of
/// `{{{{…}}}}` would pin a thread-pool thread for minutes.
///
/// Real math is nowhere near this: KaTeX's own test corpus tops out in the low
/// tens, so anything past this cap is a bomb, not a document. Over-deep TeX
/// degrades to escaped source like any other TeX we can't render.
pub const MAX_TEX_NESTING_DEPTH: usize = 64;

/// Deepest group nesting in a TeX expression.
///
/// Deliberately over-counts rather than under-counts (`\begin{matrix}` scores
/// both its `\begin` and its braces): this is a safety cap, so guessing high is
/// the harmless direction. It never goes below zero, so closers that close
/// nothing can't pay for nesting in advance. Works on bytes so a multi-byte
/// character after a backslash can't split a `char` boundary.
fn tex_nesting_depth(tex: &str) -> usize {
    let bytes = tex.as_bytes();
    let mut depth: usize = 0;
    let mut deepest: usize = 0;
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'\\' {
            let word = control_word(bytes, i + 1);
            match word {
                b"left" | b"begin" => depth += 1,
                b"right" | b"end" => depth = depth.saturating_sub(1),
                _ => {}
            }
            // A control word, or one escaped character: `\{` and `\}` are
            // literal braces, not grouping.
            i += 1 + word.len().max(1);
        } else {
            match bytes[i] {
                b'{' => depth += 1,
                b'}' => depth = depth.saturating_sub(1),
                _ => {}
            }
            i += 1;
        }
        deepest = deepest.max(depth);
    }

    deepest
}

/// The control word starting at `start`: a run of ASCII letters, as
/// pulldown-latex lexes one. Empty for a control symbol like `\{`.
fn control_word(bytes: &[u8], start: usize) -> &[u8] {
    let rest = bytes.get(start..).unwrap_or_default();
    let len = rest.iter().take_while(|b| b.is_ascii_alphabetic()).count();
    &rest[..len]
}

/// pulldown-latex's primitives that define a macro (`primitives.rs`).
///
/// Macros are the only way a short expression expands into a large one: a
/// 1 KB `\def` pair renders to ~300 KB of MathML, and pulldown-latex only
/// stops expansion at 1 MB per expression. Real feed and Markdown math has no
/// use for them (each expression is rendered on its own, so a definition can't
/// even be shared), so TeX that defines one isn't rendered.
const MACRO_DEFINITIONS: &[&[u8]] = &[
    b"def",
    b"let",
    b"futurelet",
    b"newcommand",
    b"renewcommand",
    b"providecommand",
];

/// Whether the TeX uses a [`MACRO_DEFINITIONS`] primitive.
fn defines_macros(tex: &str) -> bool {
    let bytes = tex.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let word = control_word(bytes, i + 1);
        if MACRO_DEFINITIONS.contains(&word) {
            return true;
        }
        // A control symbol (`\\`, `\{`) is one character long.
        i += 1 + word.len().max(1);
    }
    false
}

/// The TeX source, escaped, as a `<code>` element.
///
/// What every expression we can't render degrades to — the author still sees
/// what they wrote, in the shape of the thing it is.
fn escaped_tex(tex: &str) -> String {
    let mut out = String::with_capacity(tex.len() + 13);
    out.push_str("<code>");
    for c in tex.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out.push_str("</code>");
    out
}

/// Renders one TeX expression to a `<math>` element.
///
/// Malformed TeX never fails: anything unrenderable — a parse error, an
/// unsupported macro, nesting past [`MAX_TEX_NESTING_DEPTH`], a macro
/// definition ([`MACRO_DEFINITIONS`]), a function name holding markup —
/// degrades to the escaped source in `<code>`.
///
/// The parse is deliberately run to completion **before** rendering rather than
/// streamed into `push_mathml`, because pulldown-latex's own error rendering
/// writes the offending TeX into `<mtext>` **unescaped** (`mathml.rs`, the
/// `Err(e)` arm of `write_event`). A `\badcmd{<style>x}` would then inject a
/// live element, and the read-path sanitizer, doing exactly what it should
/// with an unclosed `<style>`, would drop the entire rest of the entry.
/// Handling the error ourselves, and refusing `\operatorname`/`\mathop` names
/// with markup characters (also written verbatim), means no input markup
/// reaches the output. Single `<`, `>` and `&` characters are written raw too
/// (`<mo><</mo>`), but always straight before an end tag, where they
/// tokenize as text.
///
/// No `<annotation>` holding the source is emitted: the read-path sanitizer
/// drops it, so it would be pure amplification.
pub fn tex_to_mathml(tex: &str, display: bool) -> String {
    if tex_nesting_depth(tex) > MAX_TEX_NESTING_DEPTH || defines_macros(tex) {
        return escaped_tex(tex);
    }

    let storage = Storage::new();
    let Ok(mut events) = Parser::new(tex, &storage).collect::<Result<Vec<_>, _>>() else {
        return escaped_tex(tex);
    };
    for event in &mut events {
        match event {
            Event::Content(Content::Function(name)) if name.contains(['<', '>', '&']) => {
                return escaped_tex(tex);
            }
            // `~`, `\ ` and `\nobreakspace`: rendered as text, this shows a
            // literal "&nbsp;" (it's escaped), and a real no-break space in
            // text is trimmed and written back as that same raw entity.
            Event::Content(Content::Text("&nbsp;")) => {
                *event = Event::Content(Content::Ordinary {
                    content: '\u{a0}',
                    stretchy: false,
                });
            }
            _ => {}
        }
    }

    let config = RenderConfig {
        display_mode: if display {
            DisplayMode::Block
        } else {
            DisplayMode::Inline
        },
        ..Default::default()
    };

    let mut mathml = String::new();
    match push_mathml(
        &mut mathml,
        events.into_iter().map(Ok::<_, Infallible>),
        config,
    ) {
        Ok(()) => mathml,
        Err(_) => escaped_tex(tex),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_inline_and_display_math() {
        let inline = tex_to_mathml("E = mc^2", false);
        assert!(inline.starts_with(r#"<math display="inline">"#), "{inline}");
        assert!(
            inline.contains("<msup><mi>c</mi><mn>2</mn></msup>"),
            "{inline}"
        );
        assert!(!inline.contains("<annotation"), "{inline}");
        let block = tex_to_mathml(r"\frac{1}{2}", true);
        assert!(block.starts_with(r#"<math display="block">"#), "{block}");
    }

    #[test]
    fn never_emits_unescaped_tex_from_a_failed_render() {
        // pulldown-latex's own error rendering writes the offending TeX into
        // `<mtext>` unescaped. The injected element below reached the read-path
        // sanitizer as an unclosed `<style>`, which correctly dropped the
        // entire rest of the entry.
        let out = tex_to_mathml(r"\badcmd{<style>x}", false);
        assert_eq!(out, r"<code>\badcmd{&lt;style&gt;x}</code>");
    }

    #[test]
    fn escapes_tex_that_closes_its_own_container() {
        // `<b` is not an attack, just an unsupported macro next to a `<`
        // comparison — the shape that makes this reachable by accident.
        let out = tex_to_mathml(r"\bm{a}<b", false);
        assert!(!out.contains("<b"), "{out}");
    }

    #[test]
    fn counts_nesting_depth_without_counting_escaped_braces() {
        assert_eq!(tex_nesting_depth("x"), 0);
        assert_eq!(tex_nesting_depth("\\frac{1}{2}"), 1);
        assert_eq!(tex_nesting_depth("\\frac{\\frac{1}{2}}{3}"), 2);
        assert_eq!(tex_nesting_depth("\\left(x\\right)"), 1);
        // `\{` and `\}` are literal braces, not grouping.
        assert_eq!(tex_nesting_depth("\\{x\\}"), 0);
        // A multi-byte character right after a backslash must not panic.
        assert_eq!(tex_nesting_depth("\\¢{x}"), 1);
    }

    #[test]
    fn does_not_render_tex_that_defines_macros() {
        for tex in [
            r"\def\a{xx}\a",
            r"\let\a=x\a",
            r"\futurelet\a\b x",
            r"\newcommand{\a}{xx}\a",
            r"\renewcommand{\a}{xx}\a",
            r"\providecommand{\a}{xx}\a",
        ] {
            assert!(tex_to_mathml(tex, false).starts_with("<code>"), "{tex}");
        }
        // Only the exact names: `\left`, `\defn`-like names and `\\def` (a
        // line break, then text) aren't definitions.
        assert!(!defines_macros(r"\left(x\right)"));
        assert!(!defines_macros(r"\deff"));
        assert!(!defines_macros(r"a\\def"));
    }

    fn nested(depth: usize) -> String {
        format!("{}x{}", "\\frac{1}{".repeat(depth), "}".repeat(depth))
    }

    #[test]
    fn degrades_tex_nested_past_the_depth_cap() {
        let out = tex_to_mathml(&nested(MAX_TEX_NESTING_DEPTH + 1), false);
        assert!(out.starts_with("<code>"), "{out}");
    }

    #[test]
    fn still_renders_tex_at_the_depth_cap() {
        let out = tex_to_mathml(&nested(MAX_TEX_NESTING_DEPTH), false);
        assert!(out.starts_with("<math"), "{out}");
    }

    #[test]
    fn does_not_spend_quadratic_time_on_deeply_nested_tex() {
        // pulldown-latex is quadratic in nesting depth and output budgets can't
        // see it: the cost is paid inside one call that returns a *small*
        // result. Unguarded, this input took ~180 s (#1431 review). Not a
        // wall-clock assertion — the point is that it completes at all.
        assert!(tex_to_mathml(&nested(100_000), false).starts_with("<code>"));
    }

    #[test]
    fn closers_cannot_pay_for_nesting_past_the_cap() {
        // `\rightarrow` is an arrow, not a `\right`; unclamped, N of them let N
        // nested fractions through at depth 0, quadratic again.
        let depth = MAX_TEX_NESTING_DEPTH + 1;
        for prefix in [r"\rightarrow", r"\end", "}"] {
            let tex = format!("{}{}", prefix.repeat(depth), nested(depth));
            assert!(tex_to_mathml(&tex, false).starts_with("<code>"), "{prefix}");
        }
        // Nor do lookalike openers count against real math.
        let arrows = r"\leftarrow".repeat(MAX_TEX_NESTING_DEPTH + 1);
        assert!(tex_to_mathml(&arrows, false).starts_with("<math"));
    }

    #[test]
    fn never_emits_markup_from_a_function_name() {
        for tex in [
            r"\operatorname{<style>}",
            r"\mathop{<b>x}",
            r"\operatorname{a&b}",
        ] {
            assert!(tex_to_mathml(tex, false).starts_with("<code>"), "{tex}");
        }
        let out = tex_to_mathml(r"\operatorname{arccotan}", false);
        assert!(out.contains("<mi>arccotan</mi>"), "{out}");
    }

    #[test]
    fn renders_no_break_spaces_as_spaces() {
        let out = tex_to_mathml(r"a~b\ c\nobreakspace d", false);
        assert!(!out.contains("nbsp"), "{out}");
        assert_eq!(out.matches('\u{a0}').count(), 3, "{out}");
    }
}
