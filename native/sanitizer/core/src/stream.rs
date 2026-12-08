//! SPIKE (not wired to any read path): a streaming allow-list pass that writes
//! every kept token itself instead of passing input bytes through.
//!
//! html5ever's standalone tokenizer reads the input; our own stack of the
//! elements we emitted decides what the browser would do with each token
//! (`stream_nesting.rs`), and the output is serialized from parsed values only.
//! Safety rests on three properties of the output, none of which depend on the
//! stack being right:
//!
//! 1. **It tokenizes exactly as written, in any tree state.** The only `<` bytes
//!    are our own tags; text escapes `& < >` and attribute values `& " < >`, so a
//!    raw-text or RCDATA state (which only an element we emit can open) ends at
//!    our own end tag and nothing else. We never emit comments, CDATA, doctypes,
//!    raw-text content, or a raw-text element other than an empty embed iframe.
//! 2. **Every element and attribute is safe in every namespace** the browser
//!    could put it in. URL attributes are checked whatever element carries them.
//! 3. **Memory is O(depth + largest token)**: the stack is capped at
//!    [`MAX_DOM_DEPTH`]; deeper elements are unwrapped.
//!
//! The stack only affects fidelity (and, with [`Nesting::Browser`], makes the
//! output well-formed: a browser builds exactly the tree the stack describes).

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::LazyLock;

use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use html5ever::{Attribute, LocalName};

use crate::classes::filter_classes;
use crate::embeds::normalize_embed;
use crate::idrefs::{
    prefix_fragment_href, prefix_func_iris, prefix_id, prefix_id_list, ARIA_IDREF_ATTRS,
    SVG_FUNC_IRI_ATTRS,
};
use crate::limits::MAX_DOM_DEPTH;
use crate::sanitize::{
    attr_allowed, canonical_align, url_schemes_for, ALLOWED_TAGS, DROP_WITH_CONTENT, IMAGE_SCHEMES,
};
use crate::stream_nesting::{is_formatting, reconstructs_before};
use crate::svg::{is_href_allowed, ALLOWED_SVG_ATTRS, ALLOWED_SVG_TAGS};
use crate::urls::{is_external_link, is_image_url_allowed, split_srcset};

/// How closely the stack follows the browser's tree builder. Spike-only switch,
/// so the properties can be measured with and without the nesting rules.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Nesting {
    /// Mirror the tree builder's rules for the allow-listed elements, so the
    /// output is well-formed.
    Browser,
    /// Only the stack: end tags pop to the nearest open element of that name,
    /// and everything still open is closed at the end.
    Minimal,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub(crate) enum Ns {
    Html,
    Svg,
    MathMl,
}

/// One element on our stack: either one we emitted, or one whose content we
/// are dropping (`dropped`), which is always the top frame while it is open.
pub(crate) struct Frame {
    pub name: LocalName,
    pub ns: Ns,
    pub dropped: bool,
    /// Cached tree-builder lookups (indices into the stack), each computed from
    /// the parent when the frame is pushed so every query is O(1).
    pub cache: ScopeCache,
    /// For an HTML formatting element: the start tag we wrote, to reopen it
    /// where the browser would reconstruct it.
    pub start_tag: Option<Box<str>>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ScopeCache {
    pub special: Option<usize>,
    pub scope_boundary: Option<usize>,
    pub list_scope_boundary: Option<usize>,
    pub html: Option<usize>,
    pub table: Option<usize>,
    pub p: Option<usize>,
    pub li: Option<usize>,
    pub dd_dt: Option<usize>,
    pub heading: Option<usize>,
    pub a: Option<usize>,
    pub cell_or_caption: Option<usize>,
}

pub(crate) struct State {
    pub out: String,
    pub stack: Vec<Frame>,
    /// Open frames by (namespace, name), so an end tag finds its element in O(1).
    pub positions: HashMap<(Ns, LocalName), Vec<usize>, BuildHasherDefault<AtomHasher>>,
    pub nesting: Nesting,
    /// The previous input token was a `<pre>` start tag (browsers drop one
    /// leading newline of its content).
    pub input_after_pre: bool,
    /// Nothing has been emitted since our last `<pre>` start tag (a serializer
    /// writes an extra newline before content that starts with one).
    pub output_pre_fresh: bool,
    /// The browser's "list of active formatting elements", less the ones still
    /// open: formatting elements closed implicitly, to reopen before the next
    /// text or inline element (`None` is a cell/caption marker).
    pub pending_formatting: Vec<Option<(LocalName, Box<str>)>>,
    /// Bytes reconstruction may still write (start and end tags), at most the
    /// input length. With the implied table elements and end tags, which cost
    /// a constant per input token, output stays within ~4× the input.
    pub reconstruct_budget: usize,
    /// Elements open inside the dropped region on top of the stack (capped at
    /// [`MAX_DOM_DEPTH`]), so only an end tag that matches none of them can
    /// end the region. `dropped_counts` makes the lookup O(1).
    pub dropped_open: Vec<LocalName>,
    pub dropped_counts: HashMap<LocalName, usize, BuildHasherDefault<AtomHasher>>,
    /// The frame an end tag named, while `pop_through` pops down to it.
    pub explicit_close: Option<usize>,
}

/// Atoms hash as their 64-bit packed value, so a multiply-mix is enough.
#[derive(Default)]
pub(crate) struct AtomHasher(u64);

impl Hasher for AtomHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.write_u64(u64::from(b));
        }
    }
    fn write_u64(&mut self, n: u64) {
        self.0 = (self.0.rotate_left(5) ^ n).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
    }
}

struct Sink {
    state: RefCell<State>,
}

/// Sanitize `html` with the streaming pass. Never fails: pathological input is
/// unwrapped past [`MAX_DOM_DEPTH`], never refused.
pub fn sanitize_streaming(html: &str, nesting: Nesting) -> String {
    let sink = Sink {
        state: RefCell::new(State {
            out: String::with_capacity(html.len()),
            stack: Vec::new(),
            positions: HashMap::default(),
            nesting,
            input_after_pre: false,
            output_pre_fresh: false,
            pending_formatting: Vec::new(),
            reconstruct_budget: html.len(),
            explicit_close: None,
            dropped_open: Vec::new(),
            dropped_counts: HashMap::default(),
        }),
    };
    let tokenizer = Tokenizer::new(sink, TokenizerOpts::default());
    let queue = BufferQueue::default();
    queue.push_back(StrTendril::from_slice(html));
    let _ = tokenizer.feed(&queue);
    tokenizer.end();
    let mut state = tokenizer.sink.state.into_inner();
    state.pop_through(0);
    state.out
}

impl TokenSink for Sink {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        let mut state = self.state.borrow_mut();
        match token {
            Token::TagToken(tag) => {
                state.input_after_pre = false;
                match tag.kind {
                    TagKind::StartTag => return state.start_tag(tag),
                    TagKind::EndTag => state.end_tag(&tag.name),
                }
            }
            Token::CharacterTokens(text) => {
                let after_pre = std::mem::take(&mut state.input_after_pre);
                let text = if after_pre {
                    text.strip_prefix('\n').unwrap_or(&text)
                } else {
                    &text
                };
                if !text.is_empty() {
                    state.text(text);
                }
            }
            Token::CommentToken(_) | Token::DoctypeToken(_) | Token::NullCharacterToken => {
                state.input_after_pre = false;
            }
            Token::EOFToken | Token::ParseError(_) => {}
        }
        TokenSinkResult::Continue
    }

    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.state
            .borrow()
            .stack
            .last()
            .is_some_and(|f| f.ns != Ns::Html)
    }
}

/// The parse context a start tag or text lands in.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Context {
    Html,
    /// HTML parsing inside an SVG `<title>`/`<desc>`: we keep only text there.
    TextOnly,
    Foreign(Ns),
}

const RAW_TEXT: &[(&str, Option<RawKind>)] = &[
    ("title", Some(RawKind::Rcdata)),
    ("textarea", Some(RawKind::Rcdata)),
    ("style", Some(RawKind::Rawtext)),
    ("xmp", Some(RawKind::Rawtext)),
    ("iframe", Some(RawKind::Rawtext)),
    ("noembed", Some(RawKind::Rawtext)),
    ("noframes", Some(RawKind::Rawtext)),
    ("noscript", Some(RawKind::Rawtext)),
    ("script", Some(RawKind::ScriptData)),
    // PLAINTEXT runs to the end of the input.
    ("plaintext", None),
];

fn raw_text_kind(name: &str) -> Option<Option<RawKind>> {
    RAW_TEXT
        .iter()
        .find(|(n, _)| *n == name)
        .map(|(_, kind)| *kind)
}

fn raw_text_result(kind: Option<RawKind>) -> TokenSinkResult<()> {
    match kind {
        Some(kind) => TokenSinkResult::RawData(kind),
        None => TokenSinkResult::Plaintext,
    }
}

fn is_mathml_text_integration_point(name: &str) -> bool {
    matches!(name, "mi" | "mo" | "mn" | "ms" | "mtext")
}

fn is_svg_html_integration_point(name: &str) -> bool {
    matches!(name, "title" | "desc" | "foreignobject")
}

static MATHML_TAGS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let start = ALLOWED_TAGS
        .iter()
        .position(|t| *t == "math")
        .expect("ALLOWED_TAGS lists MathML from `math` on");
    ALLOWED_TAGS[start..].iter().copied().collect()
});
static HTML_TAGS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    ALLOWED_TAGS
        .iter()
        .copied()
        .filter(|t| !MATHML_TAGS.contains(t))
        .collect()
});
static SVG_TAGS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| ALLOWED_SVG_TAGS.iter().copied().collect());
static SVG_ATTRS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| ALLOWED_SVG_ATTRS.iter().copied().collect());

/// MathML elements we keep: the tail of [`ALLOWED_TAGS`] from `math` on.
fn mathml_allowed(name: &str) -> bool {
    MATHML_TAGS.contains(name)
}

fn html_allowed(name: &str) -> bool {
    HTML_TAGS.contains(name)
}

pub(crate) fn is_void(name: &str) -> bool {
    matches!(
        name,
        "br" | "hr" | "img" | "wbr" | "input" | "col" | "source" | "track"
    )
}

/// Start tags that end foreign content (the tree builder's breakout list).
pub(crate) fn is_breakout(tag: &Tag) -> bool {
    match &*tag.name {
        "b" | "big" | "blockquote" | "body" | "br" | "center" | "code" | "dd" | "div" | "dl"
        | "dt" | "em" | "embed" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "head" | "hr" | "i"
        | "img" | "li" | "listing" | "menu" | "meta" | "nobr" | "ol" | "p" | "pre" | "ruby"
        | "s" | "small" | "span" | "strong" | "strike" | "sub" | "sup" | "table" | "tt" | "u"
        | "ul" | "var" => true,
        "font" => tag
            .attrs
            .iter()
            .any(|a| matches!(&*a.name.local, "color" | "face" | "size")),
        _ => false,
    }
}

impl State {
    fn context(&self, start_tag: Option<&str>) -> Context {
        let Some(top) = self.stack.last() else {
            return Context::Html;
        };
        match top.ns {
            Ns::Html => Context::Html,
            Ns::MathMl
                if is_mathml_text_integration_point(&top.name)
                    && !matches!(start_tag, Some("mglyph" | "malignmark")) =>
            {
                Context::Html
            }
            Ns::Svg if is_svg_html_integration_point(&top.name) => Context::TextOnly,
            ns => Context::Foreign(ns),
        }
    }

    fn top_dropped(&self) -> bool {
        self.stack.last().is_some_and(|f| f.dropped)
    }

    // ---- Start tags ----

    fn start_tag(&mut self, tag: Tag) -> TokenSinkResult<()> {
        if self.top_dropped() {
            let top = self.stack.last_mut().expect("checked");
            let foreign_content = top.ns != Ns::Html
                && !(top.ns == Ns::Svg && is_svg_html_integration_point(&top.name))
                && top.name != *"annotation-xml";
            if foreign_content && self.nesting == Nesting::Browser && is_breakout(&tag) {
                let index = self.stack.len() - 1;
                self.pop_through(index);
                // Fall through: the breakout pops the rest of the foreign content.
            } else {
                if top.name == *"select" && tag.name == *"select" {
                    // A `<select>` inside a select is parsed as `</select>`.
                    let index = self.stack.len() - 1;
                    self.pop_through(index);
                    return TokenSinkResult::Continue;
                }
                let opens = if foreign_content {
                    !tag.self_closing
                } else {
                    !is_void(&tag.name)
                };
                if opens && self.dropped_open.len() < MAX_DOM_DEPTH {
                    *self.dropped_counts.entry(tag.name.clone()).or_default() += 1;
                    self.dropped_open.push(tag.name.clone());
                }
                if !foreign_content {
                    if let Some(kind) = raw_text_kind(&tag.name) {
                        return raw_text_result(kind);
                    }
                }
                return TokenSinkResult::Continue;
            }
        }
        loop {
            match self.context(Some(&tag.name)) {
                Context::Foreign(ns) => {
                    if self.nesting == Nesting::Browser && is_breakout(&tag) {
                        self.pop_foreign();
                        continue;
                    }
                    self.foreign_start(ns, &tag);
                    return TokenSinkResult::Continue;
                }
                context => return self.html_start(tag, context == Context::TextOnly),
            }
        }
    }

    /// Pop until the current node is an HTML element or an integration point.
    fn pop_foreign(&mut self) {
        while let Some(top) = self.stack.last() {
            let at_html = top.ns == Ns::Html
                || (top.ns == Ns::MathMl && is_mathml_text_integration_point(&top.name))
                || (top.ns == Ns::Svg && is_svg_html_integration_point(&top.name));
            if at_html {
                return;
            }
            let index = self.stack.len() - 1;
            self.pop_through(index);
        }
    }

    fn foreign_start(&mut self, ns: Ns, tag: &Tag) {
        let name = &*tag.name;
        let allowed = match ns {
            Ns::Svg => SVG_TAGS.contains(name),
            _ => mathml_allowed(name),
        };
        let at_depth_limit = self.stack.len() >= MAX_DOM_DEPTH;
        if !allowed || (at_depth_limit && !tag.self_closing) {
            // SVG drops a disallowed element with its subtree; MathML unwraps,
            // except for its annotations (raw TeX source, and an mXSS gadget).
            let drop = ns == Ns::Svg || DROP_WITH_CONTENT.contains(&name);
            if drop && !tag.self_closing && !(allowed && at_depth_limit) {
                self.push(tag.name.clone(), ns, true);
            }
            return;
        }
        self.emit_start(ns, tag);
        if tag.self_closing {
            self.emit_end(ns, &tag.name);
        } else {
            self.push(tag.name.clone(), ns, false);
        }
    }

    fn html_start(&mut self, mut tag: Tag, text_only: bool) -> TokenSinkResult<()> {
        if tag.name == *"image" {
            tag.name = LocalName::from("img");
        }
        let name = tag.name.clone();
        if let Some(kind) = raw_text_kind(&name) {
            if name == *"iframe" && !text_only {
                if let Some(attrs) = iframe_attrs(&tag.attrs) {
                    if self.place_html_start(&name) {
                        self.emit_raw_start("iframe", &attrs);
                        self.emit_end(Ns::Html, &name);
                    }
                }
            }
            self.push(name, Ns::Html, true);
            return raw_text_result(kind);
        }
        if DROP_WITH_CONTENT.contains(&&*name) || name == *"select" {
            self.push(name, Ns::Html, true);
            return TokenSinkResult::Continue;
        }
        let (ns, allowed) = match &*name {
            "svg" => (Ns::Svg, true),
            "math" => (Ns::MathMl, true),
            n => (Ns::Html, html_allowed(n)),
        };
        let void = ns == Ns::Html && is_void(&name);
        let self_closing = void || (ns != Ns::Html && tag.self_closing);
        if !allowed || text_only || (!self_closing && self.stack.len() >= MAX_DOM_DEPTH) {
            return TokenSinkResult::Continue;
        }
        if name == *"input" {
            let Some(attrs) = input_attrs(&tag.attrs) else {
                return TokenSinkResult::Continue;
            };
            if self.place_html_start(&name) {
                self.emit_raw_start("input", &attrs);
            }
            return TokenSinkResult::Continue;
        }
        if !self.place_html_start(&name) {
            return TokenSinkResult::Continue;
        }
        if reconstructs_before(&name) {
            self.reconstruct_formatting();
        }
        let tag_start = self.out.len();
        self.emit_start(ns, &tag);
        if self_closing {
            if ns != Ns::Html {
                self.emit_end(ns, &name);
            }
        } else {
            self.push(name.clone(), ns, false);
            if ns == Ns::Html && is_formatting(&name) {
                let written = self.out[tag_start..].into();
                if let Some(frame) = self.stack.last_mut() {
                    frame.start_tag = Some(written);
                }
            }
            if name == *"pre" {
                self.input_after_pre = true;
                self.output_pre_fresh = true;
            }
        }
        TokenSinkResult::Continue
    }

    // ---- End tags ----

    fn end_tag(&mut self, name: &LocalName) {
        if self.top_dropped() {
            let index = self.stack.len() - 1;
            if self.dropped_counts.get(name).is_some_and(|&n| n > 0) {
                while let Some(open) = self.dropped_open.pop() {
                    if let Some(n) = self.dropped_counts.get_mut(&open) {
                        *n -= 1;
                    }
                    if open == *name {
                        break;
                    }
                }
                return;
            }
            if self.stack[index].name == *name {
                self.pop_through(index);
                return;
            }
            // An end tag for an element we emitted closes the dropped region
            // too, so one unclosed `<option>` can't swallow the rest.
            if self.end_tag_target(name, index).is_none() {
                return;
            }
            self.pop_through(index);
        }
        self.forget_formatting(name);
        let top = self.stack.len();
        if let Some(target) = self.end_tag_target(name, top) {
            self.explicit_close = Some(target);
            self.pop_through(target);
            self.explicit_close = None;
        } else if self.nesting == Nesting::Browser
            && name == "br"
            && matches!(self.context(Some("br")), Context::Html)
        {
            // `</br>` is parsed as `<br>`.
            if self.place_html_start(name) {
                self.out.push_str("<br>");
                self.output_pre_fresh = false;
            }
        }
    }

    // ---- Text ----

    fn text(&mut self, text: &str) {
        if self.top_dropped() {
            return;
        }
        if !self.place_text(text) {
            return;
        }
        self.reconstruct_formatting();
        if std::mem::take(&mut self.output_pre_fresh) && text.starts_with('\n') {
            self.out.push('\n');
        }
        escape_into(text, false, &mut self.out);
    }

    // ---- Stack ----

    pub(crate) fn push(&mut self, name: LocalName, ns: Ns, dropped: bool) {
        if ns == Ns::Html && !dropped && matches!(&*name, "td" | "th" | "caption") {
            self.note_marker();
        }
        let index = self.stack.len();
        let cache = self.scope_cache_for(&name, ns, index);
        self.positions
            .entry((ns, name.clone()))
            .or_default()
            .push(index);
        self.stack.push(Frame {
            name,
            ns,
            dropped,
            cache,
            start_tag: None,
        });
    }

    /// Pop (emitting end tags for) every frame from the top down to and
    /// including `index`.
    pub(crate) fn pop_through(&mut self, index: usize) {
        while self.stack.len() > index {
            let frame = self.stack.pop().expect("non-empty");
            if let Some(list) = self.positions.get_mut(&(frame.ns, frame.name.clone())) {
                list.pop();
            }
            if frame.dropped {
                self.dropped_open.clear();
                self.dropped_counts.clear();
            } else {
                self.emit_end(frame.ns, &frame.name);
            }
            let explicit = self.explicit_close == Some(self.stack.len());
            self.note_popped(frame, explicit);
        }
    }

    /// The nearest open frame of `(ns, name)` below `limit`.
    pub(crate) fn nearest(&self, ns: Ns, name: &LocalName, limit: usize) -> Option<usize> {
        let list = self.positions.get(&(ns, name.clone()))?;
        list.iter().rev().copied().find(|&i| i < limit)
    }

    // ---- Output ----

    fn emit_start(&mut self, ns: Ns, tag: &Tag) {
        let name = &*tag.name;
        let attrs = match ns {
            Ns::Svg => svg_attrs(name, &tag.attrs),
            _ => html_attrs(name, &tag.attrs),
        };
        let out_name = if ns == Ns::Svg {
            svg_tag_case(name)
        } else {
            name
        };
        self.emit_raw_start(out_name, &attrs);
    }

    pub(crate) fn emit_raw_start(&mut self, name: &str, attrs: &[OutAttr]) {
        self.output_pre_fresh = false;
        self.out.push('<');
        self.out.push_str(name);
        for (k, v) in attrs {
            self.out.push(' ');
            self.out.push_str(k);
            self.out.push_str("=\"");
            escape_into(v, true, &mut self.out);
            self.out.push('"');
        }
        self.out.push('>');
    }

    pub(crate) fn emit_end(&mut self, ns: Ns, name: &str) {
        self.output_pre_fresh = false;
        self.out.push_str("</");
        self.out.push_str(if ns == Ns::Svg {
            svg_tag_case(name)
        } else {
            name
        });
        self.out.push('>');
    }
}

/// The HTML serialization algorithm's escaping: text escapes `& < > NBSP`,
/// attribute values also `"`.
fn escape_into(s: &str, attr: bool, out: &mut String) {
    let bytes = s.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        let replacement = match bytes[i] {
            b'&' => "&amp;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'"' if attr => "&quot;",
            // U+00A0 is C2 A0; C2 only ever leads U+0080..U+00BF.
            0xC2 if bytes.get(i + 1) == Some(&0xA0) => "&nbsp;",
            _ => {
                i += 1;
                continue;
            }
        };
        out.push_str(&s[start..i]);
        out.push_str(replacement);
        i += if bytes[i] == 0xC2 { 2 } else { 1 };
        start = i;
    }
    out.push_str(&s[start..]);
}

// ---- Attributes ----
//
// Values arrive entity-decoded and leave escaped, so every check sees what a
// browser sees and every rewrite is idempotent by construction.

fn is_idref_list(name: &str) -> bool {
    name == "headers" || ARIA_IDREF_ATTRS.contains(&name)
}

/// An attribute to write: name and unescaped value.
pub(crate) type OutAttr<'a> = (Cow<'a, str>, Cow<'a, str>);

static ALWAYS_ALLOWED: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    crate::sanitize::GLOBAL_ATTRS
        .iter()
        .chain(crate::sanitize::MATHML_ATTRS)
        .copied()
        .collect()
});

/// `data-*`/`aria-*` admit any name the tokenizer produces; keep only plain
/// ones, so the only `<`, `"` or `'` in the output are in our own syntax.
fn html_attr_allowed(tag: &str, name: &str) -> bool {
    ALWAYS_ALLOWED.contains(name)
        || (attr_allowed(tag, name)
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')))
}

fn html_attrs<'a>(tag: &str, attrs: &'a [Attribute]) -> Vec<OutAttr<'a>> {
    let mut kept: Vec<OutAttr<'a>> = Vec::with_capacity(attrs.len() + 2);
    let mut external = false;
    for attr in attrs {
        let name: &'a str = &attr.name.local;
        let value: &'a str = &attr.value;
        if !html_attr_allowed(tag, name) || (tag == "img" && name == "loading") {
            continue;
        }
        let value: Cow<'a, str> = match name {
            "class" => match filter_classes(value) {
                Some(kept) => Cow::Owned(kept),
                None => continue,
            },
            "align" => match canonical_align(value) {
                Some(canonical) => Cow::Borrowed(canonical),
                None => continue,
            },
            "id" | "name" => Cow::Owned(prefix_id(value)),
            "srcset" => {
                if !split_srcset(value)
                    .iter()
                    .all(|c| is_image_url_allowed(c.url, IMAGE_SCHEMES))
                {
                    continue;
                }
                Cow::Borrowed(value)
            }
            _ if is_idref_list(name) => Cow::Owned(prefix_id_list(value)),
            _ => match url_schemes_for(tag, name) {
                Some(schemes) => {
                    if !is_image_url_allowed(value, schemes) {
                        continue;
                    }
                    if name == "href" {
                        external = is_external_link(value);
                        match prefix_fragment_href(value) {
                            Some(prefixed) => Cow::Owned(prefixed),
                            None => Cow::Borrowed(value),
                        }
                    } else {
                        Cow::Borrowed(value)
                    }
                }
                None => Cow::Borrowed(value),
            },
        };
        kept.push((Cow::Borrowed(name), value));
    }
    if tag == "a" && external {
        kept.push(("target".into(), "_blank".into()));
        kept.push(("rel".into(), "noopener noreferrer".into()));
    } else if tag == "img" {
        kept.push(("loading".into(), "lazy".into()));
    }
    kept
}

fn svg_attrs<'a>(tag: &str, attrs: &'a [Attribute]) -> Vec<OutAttr<'a>> {
    let mut kept: Vec<OutAttr<'a>> = Vec::with_capacity(attrs.len() + 2);
    let mut external = false;
    for attr in attrs {
        let name: &'a str = &attr.name.local;
        let value: &'a str = &attr.value;
        if !SVG_ATTRS.contains(name) {
            continue;
        }
        let value: Cow<'a, str> = if name == "href" || name == "xlink:href" {
            if !is_href_allowed(tag, value) {
                continue;
            }
            if tag == "a" {
                external |= is_external_link(value);
            }
            match prefix_fragment_href(value) {
                Some(prefixed) => Cow::Owned(prefixed),
                None => Cow::Borrowed(value),
            }
        } else if name == "id" || name == "name" {
            Cow::Owned(prefix_id(value))
        } else if SVG_FUNC_IRI_ATTRS.contains(&name) {
            Cow::Owned(prefix_func_iris(value))
        } else {
            Cow::Borrowed(value)
        };
        kept.push((Cow::Borrowed(svg_attr_case(name)), value));
    }
    if tag == "a" && external {
        kept.push(("target".into(), "_blank".into()));
        kept.push(("rel".into(), "noopener noreferrer".into()));
    }
    kept
}

fn iframe_attrs(attrs: &[Attribute]) -> Option<Vec<OutAttr<'_>>> {
    let src = attrs.iter().find(|a| &*a.name.local == "src")?;
    let embed = normalize_embed(&src.value)?;
    let mut kept: Vec<OutAttr<'_>> = attrs
        .iter()
        .filter(|a| matches!(&*a.name.local, "width" | "height" | "title"))
        .map(|a| (Cow::Borrowed(&*a.name.local), Cow::Borrowed(&*a.value)))
        .collect();
    kept.push(("src".into(), embed.src.into()));
    kept.push(("sandbox".into(), embed.sandbox.into()));
    kept.push(("allow".into(), embed.allow.into()));
    kept.push(("allowfullscreen".into(), "".into()));
    kept.push(("loading".into(), "lazy".into()));
    Some(kept)
}

fn input_attrs(attrs: &[Attribute]) -> Option<Vec<OutAttr<'static>>> {
    let is_checkbox = attrs
        .iter()
        .any(|a| &*a.name.local == "type" && a.value.trim().eq_ignore_ascii_case("checkbox"));
    if !is_checkbox {
        return None;
    }
    let mut kept: Vec<OutAttr<'static>> = vec![("type".into(), "checkbox".into())];
    if attrs.iter().any(|a| &*a.name.local == "checked") {
        kept.push(("checked".into(), "".into()));
    }
    kept.push(("disabled".into(), "".into()));
    Some(kept)
}

/// The tree builder's SVG tag-name case adjustment, for the names we keep.
fn svg_tag_case(name: &str) -> &str {
    const ADJUSTED: &[&str] = &[
        "altGlyph",
        "altGlyphDef",
        "altGlyphItem",
        "clipPath",
        "feBlend",
        "feColorMatrix",
        "feComponentTransfer",
        "feComposite",
        "feConvolveMatrix",
        "feDiffuseLighting",
        "feDisplacementMap",
        "feDistantLight",
        "feDropShadow",
        "feFlood",
        "feFuncA",
        "feFuncB",
        "feFuncG",
        "feFuncR",
        "feGaussianBlur",
        "feImage",
        "feMerge",
        "feMergeNode",
        "feMorphology",
        "feOffset",
        "fePointLight",
        "feSpecularLighting",
        "feSpotLight",
        "feTile",
        "feTurbulence",
        "glyphRef",
        "linearGradient",
        "radialGradient",
        "textPath",
    ];
    ADJUSTED
        .iter()
        .find(|a| a.eq_ignore_ascii_case(name))
        .copied()
        .unwrap_or(name)
}

/// The tree builder's SVG attribute-name case adjustment, for the names we keep.
fn svg_attr_case(name: &str) -> &str {
    const ADJUSTED: &[&str] = &[
        "attributeName",
        "attributeType",
        "baseFrequency",
        "clipPathUnits",
        "diffuseConstant",
        "edgeMode",
        "filterUnits",
        "glyphRef",
        "gradientTransform",
        "gradientUnits",
        "kernelMatrix",
        "kernelUnitLength",
        "keyPoints",
        "keySplines",
        "keyTimes",
        "lengthAdjust",
        "markerHeight",
        "markerUnits",
        "markerWidth",
        "maskContentUnits",
        "maskUnits",
        "numOctaves",
        "pathLength",
        "patternContentUnits",
        "patternTransform",
        "patternUnits",
        "preserveAlpha",
        "preserveAspectRatio",
        "primitiveUnits",
        "refX",
        "refY",
        "repeatCount",
        "repeatDur",
        "specularConstant",
        "specularExponent",
        "spreadMethod",
        "startOffset",
        "stdDeviation",
        "stitchTiles",
        "surfaceScale",
        "systemLanguage",
        "tableValues",
        "targetX",
        "targetY",
        "textLength",
        "viewBox",
        "xChannelSelector",
        "yChannelSelector",
        "zoomAndPan",
    ];
    ADJUSTED
        .iter()
        .find(|a| a.eq_ignore_ascii_case(name))
        .copied()
        .unwrap_or(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use scraper::Html;

    /// Every attribute a browser would see on the output, by element.
    fn parsed_attrs(html: &str) -> Vec<(String, String, String)> {
        let doc = Html::parse_fragment(html);
        doc.tree
            .nodes()
            .filter_map(|n| n.value().as_element())
            .flat_map(|el| {
                el.attrs()
                    .map(|(k, v)| (el.name().to_string(), k.to_string(), v.to_string()))
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    #[test]
    fn past_bypasses_leave_no_live_markup() {
        // Each of these was a working injection against the lol_html pass
        // (#1637/#2446, #2454, the raw-text unwrap mXSS, the end-tag dropper).
        for input in [
            r#"<img src=x data-a/=" title="z onerror=alert(1) z">"#,
            "<iframe src=\"https://www.youtube.com/embed/x\"><foo></iframe><p title=\"</iframe><img src=x onerror=alert(1)>\">",
            "<math><iframe src=\"https://www.youtube.com/embed/x\"/><p title=\"</iframe><img src=x onerror=alert(1)>\">",
            "<title><img src=x onerror=alert(1)></title>",
            "<<foo>img src=x onerror=alert(1)>",
            "<p>a</body \" x=\"y><img src=q onerror=alert(1)>\">",
            "<select><xmp><script>alert(1)</script></xmp></select>",
            "<frameset><style><img src=x onerror=alert(1)></style>",
            "<svg><style><img src=x onerror=alert(1)></style></svg>",
            "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
        ] {
            for nesting in [Nesting::Browser, Nesting::Minimal] {
                let out = sanitize_streaming(input, nesting);
                for (el, name, value) in parsed_attrs(&out) {
                    assert!(!name.starts_with("on"), "{input} -> {out}: {el} {name}");
                    assert!(!value.contains("javascript"), "{input} -> {out}");
                }
                assert!(!out.contains("<script"), "{input} -> {out}");
            }
        }
    }

    #[test]
    fn output_has_no_markup_characters_but_our_own_tags() {
        let out = sanitize_streaming(
            r#"<p title="a<b>&quot;c" data-x='>'>x &lt; y <![CDATA[z]]></p>"#,
            Nesting::Browser,
        );
        assert_eq!(
            out,
            r#"<p title="a&lt;b&gt;&quot;c" data-x="&gt;">x &lt; y </p>"#
        );
    }

    #[test]
    fn urls_are_checked_on_every_element_that_carries_them() {
        let out = sanitize_streaming(
            r#"<svg><a href="javascript:alert(1)">x</a><a xlink:href="javascript:alert(1)">y</a><image href="data:text/html,x"/></svg>"#,
            Nesting::Browser,
        );
        assert!(!out.contains("javascript"), "{out}");
        assert!(!out.contains("data:text"), "{out}");
    }

    #[test]
    fn name_is_namespaced_in_every_namespace() {
        // An SVG `<a name>` that a browser puts in HTML would clobber `window`.
        let out = sanitize_streaming(r#"<svg><a name="x">y</a></svg>"#, Nesting::Browser);
        assert!(out.contains(r#"name="uc-x""#), "{out}");
    }

    #[test]
    fn a_dropped_region_ends_only_at_its_own_end_tag() {
        // draw.io exports: HTML labels in a dropped foreignObject, then SVG.
        let out = sanitize_streaming(
            "<div><svg><switch><foreignObject><div><div>A</div></div></foreignObject>\
             <text>A</text></switch><rect width=\"1\"/></svg><p>after</p></div>",
            Nesting::Browser,
        );
        assert_eq!(
            out,
            "<div><svg><switch><text>A</text></switch><rect width=\"1\"></rect></svg>\
             <p>after</p></div>"
        );
        assert_eq!(
            sanitize_streaming(
                "<svg><g transform=\"scale(2)\"><foo><g></g></foo><circle r=\"5\"/></g></svg>",
                Nesting::Browser
            ),
            "<svg><g transform=\"scale(2)\"><circle r=\"5\"></circle></g></svg>"
        );
        // An unclosed option still ends with the element around it.
        assert_eq!(
            sanitize_streaming("<div><option>a<option>b</div>c", Nesting::Browser),
            "<div></div>c"
        );
        // A second `<select>` is parsed as `</select>`.
        assert_eq!(
            sanitize_streaming("<select><select><p>after</p>", Nesting::Browser),
            "<p>after</p>"
        );
    }

    #[test]
    fn data_attribute_names_are_plain() {
        let out = sanitize_streaming(r#"<p data-a<img="x" data-ok="y">t</p>"#, Nesting::Browser);
        assert_eq!(out, r#"<p data-ok="y">t</p>"#);
    }

    #[test]
    fn deep_nesting_is_unwrapped_not_refused() {
        let input = format!("{}x{}", "<div>".repeat(5000), "</div>".repeat(5000));
        let out = sanitize_streaming(&input, Nesting::Browser);
        assert_eq!(out.matches("<div>").count(), MAX_DOM_DEPTH);
        assert!(out.contains('x'));
    }

    #[test]
    fn formatting_is_reconstructed_where_a_browser_would() {
        assert_eq!(
            sanitize_streaming("<p><i>a</p><p>b</i>c</p>", Nesting::Browser),
            "<p><i>a</i></p><p><i>b</i>c</p>"
        );
        // Not into table structure, where only cells may follow.
        assert_eq!(
            sanitize_streaming("<a>x<table> <tr><td>y</table></a>", Nesting::Browser),
            "<a>x<table> <tbody><tr><td>y</td></tr></tbody></table></a>"
        );
        assert_eq!(
            sanitize_streaming("<ul><li><b>a</li><li>b</b>c</li></ul>", Nesting::Browser),
            "<ul><li><b>a</b></li><li><b>b</b>c</li></ul>"
        );
    }

    #[test]
    fn reconstruction_output_is_bounded_by_the_input() {
        let link = format!("<a href=\"https://e.com/{}\">", "x".repeat(2000));
        let input = format!("{link}{}", "<p>y</p>".repeat(20_000));
        let out = sanitize_streaming(&input, Nesting::Browser);
        assert!(
            out.len() < 3 * input.len(),
            "{} vs {}",
            out.len(),
            input.len()
        );
    }
}
