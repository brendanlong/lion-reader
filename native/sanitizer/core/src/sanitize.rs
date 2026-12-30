//! The allow-list pass: html5ever's tokenizer reads the input, and every kept
//! tag, attribute and text run is written from the parsed values. No input
//! bytes pass through. Safety rests on three properties of the output, none of
//! which depend on our model of the input being right:
//!
//! 1. **It tokenizes exactly as written, in any tree state.** The only `<` are
//!    our own tags: text escapes `& < >` and attribute values `& " < >`, and
//!    attribute names are allow-listed plain names. We never write comments,
//!    CDATA, doctypes or raw-text content, and the only raw-text elements we
//!    write are an empty embed `<iframe></iframe>` and SVG `<title>` holding
//!    escaped text, so any raw-text state ends at our own end tag.
//! 2. **Every element and attribute is safe in every namespace** a browser
//!    could put it in (`allowlist.rs`): URL attributes are checked on every
//!    element that carries them, and `name` is namespaced like `id`.
//! 3. **Memory is O(depth + largest token + largest MathJax container):**
//!    the stack is capped at [`MAX_DOM_DEPTH`] (plus at most three implied
//!    table elements), and deeper elements are unwrapped. Nothing is ever
//!    refused.
//!
//! Our stack of emitted elements follows the tree builder's nesting rules for
//! the allow-listed elements (`nesting.rs`), so the output is well-formed: a
//! browser builds exactly the tree the stack describes. That is for fidelity
//! and idempotence, not safety. Getting it wrong costs rendering, never safety.
//!
//! MathJax CHTML (`<mjx-container>`) is collected as the tokens arrive,
//! converted to MathML (`mathjax.rs`) and fed back into the tokenizer in its
//! place, so it goes through the same allow-list as everything else. So is
//! the MathML for a math image (`math_images.rs`). What MathJax feeds back
//! can hold a math image (in its assistive MathML, or as the tag ending an
//! unclosed container), but MathML rendered from TeX never holds an `<img>`
//! or `<mjx-*>`, so every chain ends there.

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
use html5ever::{Attribute, LocalName, TokenizerResult};

use crate::allowlist::{
    attr_allowed, canonical_align, is_href_allowed, url_schemes_for, ALLOWED_SVG_ATTRS,
    ALLOWED_SVG_TAGS, DROP_WITH_CONTENT, GLOBAL_ATTRS, HTML_TAGS, IMAGE_SCHEMES, MATHML_ATTRS,
    MATHML_TAGS,
};
use crate::classes::filter_classes;
use crate::embeds::normalize_embed;
use crate::idrefs::{
    prefix_fragment_href, prefix_func_iris, prefix_id, prefix_id_list, ARIA_IDREF_ATTRS,
    SVG_FUNC_IRI_ATTRS,
};
use crate::limits::MAX_DOM_DEPTH;
use crate::math_images::math_image_to_mathml;
use crate::mathjax::convert_container;
use crate::nesting::{is_formatting, is_html_whitespace, reconstructs_before};
use crate::urls::{is_external_link, is_image_url_allowed, split_srcset};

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
    /// The previous input token was a `<pre>` start tag (browsers drop one
    /// leading newline of its content).
    pub input_after_pre: bool,
    /// Nothing has been emitted since our last `<pre>` start tag (a serializer
    /// writes an extra newline before content that starts with one).
    pub output_pre_fresh: bool,
    /// The browser's "list of active formatting elements", less the ones still
    /// open: formatting elements closed implicitly, to reopen before the next
    /// text or inline element (`None` is a cell/caption marker).
    pub pending_formatting: Vec<FormattingSegment>,
    /// Bytes reconstruction may still write (start and end tags): the input's
    /// length plus room for short inputs. With the implied table elements and
    /// end tags, which cost a constant per input token, output stays within
    /// ~5× the input. Once spent, nothing more is tracked.
    pub reconstruct_budget: usize,
    /// Elements open inside the dropped region on top of the stack (capped at
    /// [`MAX_DOM_DEPTH`]), so only an end tag that matches none of them can
    /// end the region. `dropped_counts` makes the lookup O(1).
    pub dropped_open: Vec<LocalName>,
    pub dropped_counts: HashMap<LocalName, usize, BuildHasherDefault<AtomHasher>>,
    /// The same for elements unwrapped inside an SVG `<title>`/`<desc>`,
    /// whose end tags would otherwise close the SVG around them.
    pub unwrapped_open: Vec<LocalName>,
    pub unwrapped_counts: HashMap<LocalName, usize, BuildHasherDefault<AtomHasher>>,
    /// The frame an end tag named, while `pop_through` pops down to it.
    pub explicit_close: Option<usize>,
    /// A `<table>` whose start tag waits for its first table part, and the
    /// stack depth it will open at (`nesting.rs`, "foster parenting").
    pub deferred_table: Option<(usize, Box<str>)>,
    /// Whether pops come from an end tag or the end of input (which end a
    /// deferred table) rather than an implied close (which carries it down).
    pub closing_explicitly: bool,
    /// The `<mjx-container>` being collected, if any.
    pub mathjax: Option<MathJaxCapture>,
    /// Converted MathML waiting to be fed back into the tokenizer.
    pub injection: Option<String>,
    pub warnings: Vec<String>,
}

/// A MathJax container's markup, re-serialized from its tokens.
pub(crate) struct MathJaxCapture {
    html: String,
    /// Whether the container's start tag was seen, and the open
    /// `mjx-assistive-mml`s and `mjx-math`s (which may hold other elements:
    /// MathML, and `<a>` for `\href`).
    open: bool,
    assistive: usize,
    math: usize,
    /// Where content an unclosed container absorbed starts in `html`.
    recover_from: usize,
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

/// Sanitize untrusted entry HTML. Never fails: pathological input is unwrapped
/// past [`MAX_DOM_DEPTH`], never refused. `warnings` collects non-fatal
/// diagnostics (MathJax drift) for the caller to log.
pub fn sanitize(html: &str, warnings: &mut Vec<String>) -> String {
    let sink = Sink {
        state: RefCell::new(State {
            out: String::with_capacity(html.len()),
            stack: Vec::new(),
            positions: HashMap::default(),
            input_after_pre: false,
            output_pre_fresh: false,
            pending_formatting: Vec::new(),
            reconstruct_budget: html.len() + 4096,
            explicit_close: None,
            dropped_open: Vec::new(),
            dropped_counts: HashMap::default(),
            unwrapped_open: Vec::new(),
            unwrapped_counts: HashMap::default(),
            deferred_table: None,
            closing_explicitly: false,
            mathjax: None,
            injection: None,
            warnings: Vec::new(),
        }),
    };
    let mut sink = sink;
    let mut input = StrTendril::from_slice(html);
    loop {
        let tokenizer = Tokenizer::new(sink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(input);
        // `Script` is html5ever's `document.write` hook: the sink stops the
        // tokenizer after a MathJax container or math image so its MathML can
        // go in front.
        while let TokenizerResult::Script(()) = tokenizer.feed(&queue) {
            let injection = tokenizer.sink.state.borrow_mut().injection.take();
            if let Some(mathml) = injection.filter(|m| !m.is_empty()) {
                queue.push_front(StrTendril::from(mathml));
            }
        }
        tokenizer.end();
        sink = tokenizer.sink;
        // A container still open at the end of the input ends there. Its
        // MathML goes to a fresh tokenizer: the input may have ended partway
        // through a token, which would otherwise swallow it.
        match sink.state.borrow_mut().finish_mathjax(true, "") {
            Some(mathml) if !mathml.is_empty() => input = StrTendril::from(mathml),
            _ => break,
        }
    }
    let mut state = sink.state.into_inner();
    state.closing_explicitly = true;
    state.pop_through(0);
    state.end_deferred_table();
    warnings.append(&mut state.warnings);
    state.out
}

impl TokenSink for Sink {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        let mut state = self.state.borrow_mut();
        if state.mathjax.is_some() {
            return state.capture_mathjax(token);
        }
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

static MATHML_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| MATHML_TAGS.iter().copied().collect());
static HTML_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| HTML_TAGS.iter().copied().collect());
static SVG_TAGS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| ALLOWED_SVG_TAGS.iter().copied().collect());
static SVG_ATTRS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| ALLOWED_SVG_ATTRS.iter().copied().collect());

fn mathml_allowed(name: &str) -> bool {
    MATHML_SET.contains(name)
}

fn html_allowed(name: &str) -> bool {
    HTML_SET.contains(name)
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
            // Start tags that end the dropped element and are then processed
            // as usual: a breakout from foreign content, and what implicitly
            // closes a select or an option.
            let ends_region = if foreign_content {
                is_breakout(&tag)
            } else {
                match (&*top.name, &*tag.name) {
                    ("select", "input" | "keygen" | "textarea") => true,
                    ("option", "option" | "optgroup") | ("optgroup", "optgroup") => {
                        self.dropped_open.is_empty()
                    }
                    _ => false,
                }
            };
            if ends_region {
                let index = self.stack.len() - 1;
                self.pop_through(index);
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
        if tag.name == *"mjx-container" {
            self.mathjax = Some(MathJaxCapture {
                html: String::new(),
                open: false,
                assistive: 0,
                math: 0,
                recover_from: 0,
            });
            return self.capture_mathjax(Token::TagToken(tag));
        }
        loop {
            match self.context(Some(&tag.name)) {
                Context::Foreign(ns) => {
                    if is_breakout(&tag) {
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
        if tag.name == *"img" {
            if let Some(mathml) = math_image_to_mathml(&tag.attrs) {
                self.injection = Some(mathml);
                return TokenSinkResult::Script(());
            }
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
        if text_only && !self_closing && self.unwrapped_open.len() < MAX_DOM_DEPTH {
            // Unwrapped, but its end tag mustn't close what we did write.
            *self.unwrapped_counts.entry(name.clone()).or_default() += 1;
            self.unwrapped_open.push(name.clone());
        }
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
        if name == *"table" {
            let start = self.out.len();
            let pre_fresh = self.output_pre_fresh;
            self.emit_start(ns, &tag);
            self.output_pre_fresh = pre_fresh;
            let tag = self.out.split_off(start).into();
            self.defer_table(tag);
            return TokenSinkResult::Continue;
        }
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
            // too, so one unclosed `<option>` can't swallow the rest; so does
            // a deferred table's, which isn't on the stack yet.
            let ends_deferred_table = self.deferred_table.is_some() && name == "table";
            if self.end_tag_target(name, index).is_none() && !ends_deferred_table {
                return;
            }
            self.pop_through(index);
        }
        if self.unwrapped_counts.get(name).is_some_and(|&n| n > 0) {
            while let Some(open) = self.unwrapped_open.pop() {
                if let Some(n) = self.unwrapped_counts.get_mut(&open) {
                    *n -= 1;
                }
                if open == *name {
                    return;
                }
            }
        }
        if matches!(&**name, "p" | "br") && matches!(self.context(None), Context::Foreign(_)) {
            // In foreign content these end tags break out to HTML.
            self.pop_foreign();
        }
        if name == "table" && self.close_deferred_table() {
            return;
        }
        let top = self.stack.len();
        if let Some(target) = self.end_tag_target(name, top) {
            // A table waiting for its first row bounds the scope of what was
            // open before it, so a browser ignores end tags for those.
            if self
                .deferred_table
                .as_ref()
                .is_some_and(|(depth, _)| target < *depth)
            {
                return;
            }
            self.explicit_close = Some(target);
            self.closing_explicitly = true;
            self.pop_through(target);
            self.closing_explicitly = false;
            self.explicit_close = None;
        } else if is_formatting(name) {
            self.forget_formatting(name);
        } else if name == "br" && matches!(self.context(Some("br")), Context::Html) {
            // `</br>` is parsed as `<br>`.
            if self.place_html_start(name) {
                self.out.push_str("<br>");
                self.output_pre_fresh = false;
            }
        }
    }

    // ---- MathJax ----

    /// Collect one token of an `<mjx-container>`. MathJax writes only `mjx-*`
    /// elements there outside its `mjx-math` and assistive MathML, and never
    /// nests containers, so any other tag there, or another container, means
    /// this one was left unclosed. It then ends before that tag, and whatever it collected
    /// after its last `</mjx-math>` or `</mjx-assistive-mml>` (content it
    /// absorbed) goes back in after the MathML. Nothing fed back can start a
    /// container, so every input byte is tokenized at most twice.
    fn capture_mathjax(&mut self, token: Token) -> TokenSinkResult<()> {
        let Some(capture) = self.mathjax.as_mut() else {
            return TokenSinkResult::Continue;
        };
        match token {
            Token::TagToken(tag) => {
                let name: &str = &tag.name;
                let another_container =
                    name == "mjx-container" && tag.kind == TagKind::StartTag && capture.open;
                // MathJax puts `<a>` (for `\href`) inside `mjx-math`, and any
                // MathML in its assistive copy.
                let expected = name.starts_with("mjx-")
                    || capture.assistive > 0
                    || (capture.math > 0 && name == "a");
                if !expected || another_container {
                    let mut rest = String::new();
                    write_raw_tag(&tag, &mut rest);
                    self.injection = self.finish_mathjax(true, &rest);
                    return TokenSinkResult::Script(());
                }
                write_raw_tag(&tag, &mut capture.html);
                let opens = tag.kind == TagKind::StartTag && !tag.self_closing;
                match (name, tag.kind) {
                    // A self-closed one is open too: `/>` means nothing on an
                    // HTML element (and what's fed back must not hold it).
                    ("mjx-container", TagKind::StartTag) => {
                        capture.open = true;
                        capture.recover_from = capture.html.len();
                    }
                    ("mjx-assistive-mml", TagKind::StartTag) if opens => capture.assistive += 1,
                    ("mjx-math", TagKind::StartTag) if opens => capture.math += 1,
                    ("mjx-container", TagKind::EndTag) => {
                        self.injection = self.finish_mathjax(false, "");
                        return TokenSinkResult::Script(());
                    }
                    ("mjx-math" | "mjx-assistive-mml", TagKind::EndTag) => {
                        if name == "mjx-assistive-mml" {
                            capture.assistive = capture.assistive.saturating_sub(1);
                        } else {
                            capture.math = capture.math.saturating_sub(1);
                        }
                        if capture.assistive == 0 && capture.math == 0 {
                            capture.recover_from = capture.html.len();
                        }
                    }
                    _ => {}
                }
                if tag.kind == TagKind::StartTag {
                    if let Some(kind) = raw_text_kind(name) {
                        return raw_text_result(kind);
                    }
                }
            }
            Token::CharacterTokens(text) => escape_into(&text, false, &mut capture.html),
            _ => {}
        }
        TokenSinkResult::Continue
    }

    /// End the container being collected: its MathML (empty if it held none),
    /// what an unclosed one absorbed, then `rest`, to be fed back into the
    /// tokenizer.
    fn finish_mathjax(&mut self, unclosed: bool, rest: &str) -> Option<String> {
        let capture = self.mathjax.take()?;
        let mut out = convert_container(&capture.html, &mut self.warnings);
        if unclosed {
            out.push_str(&capture.html[capture.recover_from..]);
        }
        out.push_str(rest);
        Some(out)
    }

    // ---- Text ----

    fn text(&mut self, text: &str) {
        if self.top_dropped() {
            return;
        }
        if !self.place_text(text) {
            return;
        }
        // Not for whitespace alone, which renders the same either way.
        if !is_html_whitespace(text) {
            self.reconstruct_formatting();
        }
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
            self.before_popping_below_deferred_table(self.stack.len() - 1);
            let frame = self.stack.pop().expect("non-empty");
            if let Some(list) = self.positions.get_mut(&(frame.ns, frame.name.clone())) {
                list.pop();
            }
            if frame.dropped {
                self.dropped_open.clear();
                self.dropped_counts.clear();
            } else {
                if frame.ns == Ns::Svg && is_svg_html_integration_point(&frame.name) {
                    self.unwrapped_open.clear();
                    self.unwrapped_counts.clear();
                }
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

/// The pending formatting after one cell or caption marker, with a count per
/// name so lookups by name don't scan.
#[derive(Default)]
pub(crate) struct FormattingSegment {
    pub entries: Vec<PendingFormatting>,
    names: HashMap<LocalName, usize, BuildHasherDefault<AtomHasher>>,
}

impl FormattingSegment {
    pub fn count(&self, name: &LocalName) -> usize {
        self.names.get(name).copied().unwrap_or(0)
    }

    pub fn push(&mut self, entry: PendingFormatting) {
        *self.names.entry(entry.name.clone()).or_default() += 1;
        self.entries.push(entry);
    }

    pub fn remove(&mut self, index: usize) {
        let entry = self.entries.remove(index);
        if let Some(n) = self.names.get_mut(&entry.name) {
            *n -= 1;
        }
    }
}

/// A formatting element closed implicitly, to reopen (`nesting.rs`).
pub(crate) struct PendingFormatting {
    /// Its depth on the stack when open; outer ones reopen first.
    pub depth: usize,
    pub name: LocalName,
    pub start_tag: Box<str>,
}

/// A collected tag, re-serialized for the MathJax converter to parse.
fn write_raw_tag(tag: &Tag, out: &mut String) {
    out.push('<');
    if tag.kind == TagKind::EndTag {
        out.push('/');
    }
    out.push_str(&tag.name);
    for attr in &tag.attrs {
        out.push(' ');
        out.push_str(&attr.name.local);
        out.push_str("=\"");
        escape_into(&attr.value, true, out);
        out.push('"');
    }
    out.push_str(if tag.self_closing { "/>" } else { ">" });
}

/// The HTML serialization algorithm's escaping: text escapes `& < > NBSP`,
/// attribute values also `"`.
pub(crate) fn escape_into(s: &str, attr: bool, out: &mut String) {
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

static ALWAYS_ALLOWED: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| GLOBAL_ATTRS.iter().chain(MATHML_ATTRS).copied().collect());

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
            "align" => match canonical_align(tag, value) {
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

    fn sanitize(html: &str) -> String {
        super::sanitize(html, &mut Vec::new())
    }

    #[test]
    fn strips_script_with_content_unwraps_unknown() {
        assert_eq!(
            sanitize("<p>ok</p><script>alert(1)</script><custom>kept</custom>"),
            "<p>ok</p>kept"
        );
    }

    #[test]
    fn removes_event_handlers_and_bad_schemes() {
        assert_eq!(
            sanitize(r#"<img src="x" onerror="alert(1)"><a href="javascript:alert(1)">x</a>"#),
            r#"<img src="x" loading="lazy"><a>x</a>"#
        );
    }

    #[test]
    fn entity_encoded_scheme_is_caught() {
        // A browser decodes `&#1;` to U+0001 and the URL parser strips leading
        // C0 controls, so these are all `javascript:` URLs.
        for url in [
            "java&#115;cript:alert(1)",
            "&#1;javascript:alert(1)",
            "&#x1;javascript:alert(1)",
            "&#31;javascript:alert(1)",
            "&#X1F;javascript:alert(1)",
            "&#00000001;javascript:alert(1)",
            "&#1javascript:alert(1)",
        ] {
            assert_eq!(sanitize(&format!(r#"<a href="{url}">x</a>"#)), "<a>x</a>");
            assert_eq!(
                sanitize(&format!(r#"<img src='{url}'>"#)),
                r#"<img loading="lazy">"#
            );
            assert_eq!(
                sanitize(&format!(r#"<img srcset="a.png 1x, {url} 2x">"#)),
                r#"<img loading="lazy">"#
            );
        }
    }

    #[test]
    fn external_links_get_target_and_rel() {
        assert_eq!(
            sanitize(r#"<a href="https://example.com">x</a><a href="/local">y</a>"#),
            r#"<a href="https://example.com" target="_blank" rel="noopener noreferrer">x</a><a href="/local">y</a>"#
        );
    }

    #[test]
    fn source_target_and_rel_never_survive() {
        // A kept `rel="opener"` would let a page our external-link check
        // missed reach `window.opener`; any link it misses must stay in the tab.
        assert_eq!(
            sanitize(r#"<a href="/local" target="_blank" rel="opener">x</a>"#),
            r#"<a href="/local">x</a>"#
        );
        // Off-site links get only ours, however the source spelled the URL
        // (`https:host` and `/\host` resolve off-site too).
        for href in ["https://e.com", "https:evil.example", "/\\evil.example"] {
            assert_eq!(
                sanitize(&format!(
                    r#"<a href="{href}" target="_self" rel="opener">x</a>"#
                )),
                format!(r#"<a href="{href}" target="_blank" rel="noopener noreferrer">x</a>"#),
                "{href}"
            );
        }
    }

    // Namespacing tests use escaped strings rather than `r#"…"#`: the literals
    // contain `"#`, which closes a single-hash raw string early.

    #[test]
    fn ids_and_in_page_links_are_namespaced_together() {
        // The pair has to move as one, or the link stops resolving.
        assert_eq!(
            sanitize("<a href=\"#intro\">go</a><h2 id=\"intro\">Intro</h2>"),
            "<a href=\"#uc-intro\">go</a><h2 id=\"uc-intro\">Intro</h2>"
        );
    }

    #[test]
    fn duplicate_id_attributes_keep_only_the_namespaced_first_copy() {
        // #2077: a browser reads the first copy, so it must become `uc-x` to
        // match the rewritten `#x` link, and no raw copy may survive for
        // parsers that read the last one.
        assert_eq!(
            sanitize("<a href=\"#x\">go</a><h2 id=\"x\" id=\"y\">t</h2>"),
            "<a href=\"#uc-x\">go</a><h2 id=\"uc-x\">t</h2>"
        );
        // Also when the first copy needs no rewrite of its own.
        assert_eq!(
            sanitize("<h2 id=\"uc-x\" id=\"y\">t</h2>"),
            "<h2 id=\"uc-x\">t</h2>"
        );
        assert_eq!(
            sanitize("<table><tr><td align=\"Center\" align=\"left\">t</td></tr></table>"),
            "<table><tbody><tr><td align=\"center\">t</td></tr></tbody></table>"
        );
    }

    #[test]
    fn duplicate_href_with_a_bad_copy_is_dropped_entirely() {
        // A rewrite of the safe copy must not resurrect the removed attribute.
        // Only the first copy exists for a browser (and the tokenizer).
        assert_eq!(
            sanitize("<a href=\"javascript:alert(1)\" href=\"#x\">t</a>"),
            "<a>t</a>"
        );
        assert_eq!(
            sanitize("<a href=\"#x\" href=\"javascript:alert(1)\">t</a>"),
            "<a href=\"#uc-x\">t</a>"
        );
    }

    #[test]
    fn namespaces_every_aria_idref_attribute() {
        // Driven off the constant so a typo in an entry can't ship silently.
        for attr in ARIA_IDREF_ATTRS {
            let out = sanitize(&format!("<p {attr}=\"a b\">x</p>"));
            assert!(
                out.contains(&format!("{attr}=\"uc-a uc-b\"")),
                "{attr} not namespaced: {out}"
            );
        }
    }

    #[test]
    fn namespaces_every_reference_kind_the_allow_list_keeps() {
        let out = sanitize("<p id=\"d\" aria-labelledby=\"l1 l2\" aria-describedby=\"d1\">x</p>");
        assert!(out.contains("id=\"uc-d\""), "{out}");
        assert!(out.contains("aria-labelledby=\"uc-l1 uc-l2\""), "{out}");
        assert!(out.contains("aria-describedby=\"uc-d1\""), "{out}");

        let table = sanitize("<table><tr><th id=\"h\">H</th><td headers=\"h\">v</td></tr></table>");
        assert!(table.contains("id=\"uc-h\""), "{table}");
        assert!(table.contains("headers=\"uc-h\""), "{table}");

        // Legacy `<a name>` is an anchor target, so it moves with the ids.
        let anchor = sanitize("<a name=\"top\"></a><a href=\"#top\">up</a>");
        assert!(anchor.contains("name=\"uc-top\""), "{anchor}");
        assert!(anchor.contains("href=\"#uc-top\""), "{anchor}");
    }

    #[test]
    fn leaves_off_site_and_bare_fragment_hrefs_alone() {
        let out = sanitize("<a href=\"https://example.com/#intro\">x</a><a href=\"#\">top</a>");
        assert!(out.contains("href=\"https://example.com/#intro\""), "{out}");
        assert!(out.contains("href=\"#\""), "{out}");
    }

    #[test]
    fn namespacing_survives_re_sanitizing() {
        // Cached summaries are re-sanitized on read, so a second pass must not
        // stack another prefix (which would break the matching id).
        let once = sanitize("<a href=\"#intro\">go</a><h2 id=\"intro\">Intro</h2>");
        assert_eq!(sanitize(&once), once);
    }

    #[test]
    fn entity_carrying_ids_stay_in_step_and_idempotent() {
        // An id and its references are rewritten from the same decoded value
        // and escaped once, so they stay in step and a second pass is a no-op.
        let once = sanitize("<h2 id=\"a&amp;b\">x</h2><a href=\"#a&amp;b\">y</a>");
        assert!(once.contains("id=\"uc-a&amp;b\""), "{once}");
        assert!(once.contains("href=\"#uc-a&amp;b\""), "{once}");
        assert_eq!(sanitize(&once), once);
    }

    #[test]
    fn a_rewritten_fragment_href_cannot_smuggle_a_scheme() {
        // The written value always begins with `#`, so no scheme can appear.
        let out = sanitize("<a href=\"#&#106;avascript:alert(1)\">x</a>");
        assert!(out.starts_with("<a href=\"#uc-"), "{out}");
    }

    #[test]
    fn does_not_namespace_aria_attributes_that_are_not_idrefs() {
        let out = sanitize("<p aria-label=\"hello\" aria-hidden=\"true\">x</p>");
        assert!(out.contains("aria-label=\"hello\""), "{out}");
        assert!(out.contains("aria-hidden=\"true\""), "{out}");
    }

    #[test]
    fn iframe_embeds_only_for_providers() {
        assert_eq!(
            sanitize(r#"<iframe src="https://evil.com/page"></iframe><p>after</p>"#),
            "<p>after</p>"
        );
        let out = sanitize(
            r#"<iframe width="560" src="https://www.youtube.com/embed/abc123?autoplay=1"></iframe>"#,
        );
        assert!(
            out.contains(r#"src="https://www.youtube-nocookie.com/embed/abc123""#),
            "{out}"
        );
        assert!(out.contains(r#"width="560""#));
        assert!(out.contains("sandbox="));
        assert!(!out.contains("autoplay"));
    }

    #[test]
    fn comments_and_doctype_removed() {
        assert_eq!(sanitize("<!DOCTYPE html><!-- hi --><p>x</p>"), "<p>x</p>");
    }

    #[test]
    fn data_uri_images_allowed_but_not_links() {
        assert_eq!(
            sanitize(r#"<img src="data:image/png;base64,AAA="><a href="data:text/html,x">x</a>"#),
            r#"<img src="data:image/png;base64,AAA=" loading="lazy"><a>x</a>"#
        );
    }

    #[test]
    fn mathml_preserved() {
        let math = r#"<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi><msup><mi>y</mi><mn>2</mn></msup></math>"#;
        assert_eq!(sanitize(math), math);
    }

    #[test]
    fn math_images_become_mathml_in_place() {
        // LessWrong's feed: inline and display math as images of their TeX.
        let html = concat!(
            r#"<p>Capacity <img src="https://www.lesswrong.com/api/mathImage?tex=d_%7Bres%7D&amp;display=0" alt="d_{res}" width="29" height="16"> matters.</p>"#,
            r#"<img src="/api/mathImage?tex=x+%5Cin+X&display=1">"#,
        );
        let out = sanitize(html);
        assert!(!out.contains("<img"), "{out}");
        assert!(
            out.contains(r#"Capacity <math display="inline"><msub><mi>d</mi>"#),
            "{out}"
        );
        assert!(out.contains(" matters.</p>"), "{out}");
        assert!(out.contains(r#"<math display="block">"#), "{out}");
        assert!(out.contains("<mo>∈</mo>"), "{out}");
    }

    #[test]
    fn other_images_and_unrenderable_math_images_degrade_safely() {
        // Not a math image: no `tex`, or another path.
        for img in [
            r#"<img src="https://e.com/api/mathImage?x=1">"#,
            r#"<img src="https://e.com/api/mathImage/x.png?tex=x">"#,
        ] {
            assert!(sanitize(img).contains("<img"), "{img}");
        }
        // TeX we can't render shows as escaped source, never as markup.
        let out = sanitize(r#"<img src="/api/mathImage?tex=%5Cbadcmd%7B%3Cb%3Ex%7D">"#);
        assert_eq!(out, r"<code>\badcmd{&lt;b&gt;x}</code>");
    }

    #[test]
    fn mathml_semantics_unwrapped_annotation_dropped() {
        // KaTeX/MathJax output: `<semantics>` wraps the presentation MathML plus
        // a TeX `<annotation>`. `<semantics>` is unwrapped (presentation kept),
        // but the annotation is dropped WITH content so the raw TeX never spills
        // out as visible text next to the equation.
        let input = r#"<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">c^2</annotation></semantics></math>"#;
        assert_eq!(
            sanitize(input),
            r#"<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><msup><mi>c</mi><mn>2</mn></msup></mrow></math>"#
        );
    }

    #[test]
    fn mathml_annotation_xml_html_payload_dropped() {
        // `<annotation-xml encoding="text/html">` is an HTML integration point
        // (classic MathML mXSS vector). It and its subtree must be dropped, not
        // unwrapped — otherwise the payload's children would be re-parsed.
        let input = r#"<math><semantics><mrow><mi>x</mi></mrow><annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml></semantics></math>"#;
        let out = sanitize(input);
        assert_eq!(out, "<math><mrow><mi>x</mi></mrow></math>");
        assert!(!out.contains("onerror"), "{out}");
        assert!(!out.contains("<img"), "{out}");
    }

    #[test]
    fn srcset_with_bad_scheme_dropped_entirely() {
        assert_eq!(
            sanitize(r#"<img src="a.png" srcset="javascript:x 1x, b.png 2x">"#),
            r#"<img src="a.png" loading="lazy">"#
        );
        let ok = r#"<img src="a.png" srcset="https://x.com/f_auto,q_auto/a.png 1x, /b.png 2x" loading="lazy">"#;
        assert_eq!(sanitize(ok), ok);
        // Every candidate a browser would split out is checked (#2335).
        for srcset in [
            "a.png\u{85}2x, javascript:x",
            "a.png, javascript:x 1x",
            "a.png ,javascript:x",
            "a 1e1x, javascript:x",
            "a (1x, y) 2x, javascript:x",
            // What absolutize makes of `,&#32;x,javascript:x`.
            "https://ex.com/p/&#32;x,javascript:x",
        ] {
            assert_eq!(
                sanitize(&format!(r#"<img src="a.png" srcset="{srcset}">"#)),
                r#"<img src="a.png" loading="lazy">"#,
                "{srcset}"
            );
        }
    }

    #[test]
    fn srcset_check_stays_linear() {
        // Linear is well under a second unoptimized; a quadratic split takes
        // tens of seconds. Loose for a loaded CI box.
        for srcset in ["a,".repeat(100_000), format!("a{}a,b", " ".repeat(50_000))] {
            let started = std::time::Instant::now();
            sanitize(&format!(r#"<img srcset="{srcset}">"#));
            let elapsed = started.elapsed();
            assert!(elapsed.as_secs() < 3, "took {elapsed:?}");
        }
    }

    #[test]
    fn stripping_many_attributes_stays_linear() {
        // Removing them one `remove_attribute` at a time took ~50 s per tag
        // here. Linear is well under a second unoptimized; loose for CI.
        let attrs: String = (0..100_000).map(|i| format!(" a{i}=1")).collect();
        for tag in [
            format!("<p{attrs}>x</p>"),
            format!("<img src=x{attrs}>"),
            format!("<input type=checkbox{attrs}>"),
            format!(r#"<iframe src="https://www.youtube.com/embed/abc123"{attrs}></iframe>"#),
        ] {
            let started = std::time::Instant::now();
            let out = sanitize(&tag);
            assert!(!out.contains("a1="), "{}", &out[..out.len().min(200)]);
            let elapsed = started.elapsed();
            assert!(elapsed.as_secs() < 3, "took {elapsed:?}");
        }
    }

    #[test]
    fn style_content_dropped() {
        assert_eq!(sanitize("<style>p{}</style><p>x</p>"), "<p>x</p>");
    }

    #[test]
    fn rawtext_element_content_is_dropped_not_unwrapped() {
        // Inside a rawtext/RCDATA element the tokenizer reads markup as text,
        // so unwrapping would re-emit it verbatim and the browser would
        // re-parse it as a live element (mXSS). All such non-allow-listed
        // elements must drop their whole subtree.
        for tag in [
            "title",
            "xmp",
            "noembed",
            "noframes",
            "noscript",
            "plaintext",
            "textarea",
        ] {
            let input = format!("<p>ok</p><{tag}><img src=x onerror=alert(1)></{tag}>");
            let out = sanitize(&input);
            assert!(
                !out.contains("onerror") && !out.contains("<img"),
                "tag {tag}: {out}"
            );
            assert!(out.starts_with("<p>ok</p>"), "tag {tag}: {out}");
        }
    }

    #[test]
    fn img_src_rejects_mailto_tel_but_keeps_data() {
        // img/source src is http/https/data only — mailto/tel are not image
        // sources.
        assert_eq!(
            sanitize(r#"<img src="mailto:x@y.com">"#),
            r#"<img loading="lazy">"#
        );
        assert_eq!(
            sanitize(r#"<img src="data:image/png;base64,AAA=">"#),
            r#"<img src="data:image/png;base64,AAA=" loading="lazy">"#
        );
    }

    #[test]
    fn img_src_data_must_be_image_mime() {
        // `data:` is allowed on image sinks only when the MIME type is image/*.
        // `data:image/svg+xml` stays (passive image context); `data:text/html`
        // and other non-image data URLs are dropped from src and srcset.
        assert_eq!(
            sanitize(r#"<img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E">"#),
            r#"<img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" loading="lazy">"#
        );
        assert_eq!(
            sanitize(r#"<img src="data:text/html,<script>alert(1)</script>">"#),
            r#"<img loading="lazy">"#
        );
        // A non-image data: candidate drops the whole srcset (all-or-nothing).
        assert_eq!(
            sanitize(r#"<img src="a.png" srcset="data:text/html,x 1x, b.png 2x">"#),
            r#"<img src="a.png" loading="lazy">"#
        );
        let ok = r#"<img srcset="data:image/png;base64,AAA= 1x, /b.png 2x" loading="lazy">"#;
        assert_eq!(sanitize(ok), ok);
    }

    #[test]
    fn task_list_checkboxes_survive_as_inert_checkboxes() {
        // The checked bit is the whole point: without it a done item and a
        // not-done item render identically (issue #1439).
        assert_eq!(
            sanitize(
                r#"<ul><li><input type="checkbox" checked="" disabled=""> done</li><li><input type="checkbox" disabled=""> todo</li></ul>"#
            ),
            r#"<ul><li><input type="checkbox" checked="" disabled=""> done</li><li><input type="checkbox" disabled=""> todo</li></ul>"#
        );
    }

    #[test]
    fn checkbox_is_rebuilt_so_it_can_carry_nothing_else() {
        // Every source attribute is dropped and `disabled` forced, so the
        // checkbox has no name/value/form binding, no handler and no id.
        let out = sanitize(
            r#"<input type="CheckBox" checked name="a" value="b" form="f" formaction="https://e.com" id="x" onclick="alert(1)" class="c">"#,
        );
        assert_eq!(out, r#"<input type="checkbox" checked="" disabled="">"#);
    }

    #[test]
    fn non_checkbox_inputs_are_removed() {
        for input in [
            r#"<input type="text" value="x">"#,
            r#"<input type="image" src="https://e.com/x.png">"#,
            r#"<input type="password">"#,
            r#"<input type="submit">"#,
            // The one type the tree builder inserts in place inside a table
            // (every other input is foster-parented out).
            r#"<input type="hidden" name="csrf" value="x">"#,
            "<input>",
        ] {
            let out = sanitize(&format!("<p>a</p>{input}<p>b</p>"));
            assert_eq!(out, "<p>a</p><p>b</p>", "{input}");
        }
    }

    #[test]
    fn table_alignment_kept_only_for_real_alignments() {
        let aligned = r#"<table><tbody><tr><th align="left">a</th><th align="center">b</th><td align="right">c</td></tr></tbody></table>"#;
        assert_eq!(sanitize(aligned), aligned);
        // Anything outside the GFM vocabulary is dropped, and `align` is not a
        // global — it only exists on cells.
        assert_eq!(
            sanitize(r#"<table><tr><td align="expression(x)">c</td></tr></table>"#),
            "<table><tbody><tr><td>c</td></tr></tbody></table>"
        );
        // `align` is scoped to cells and images, not global — including on the
        // legacy-HTML tags where it used to be valid, which is where it would
        // most plausibly creep back in from feed markup.
        for tag in ["p", "table", "tr", "col", "colgroup", "div", "mtd"] {
            let out = sanitize(&format!("<{tag} align=\"center\">x</{tag}>"));
            assert!(!out.contains("align"), "{tag}: {out}");
        }
    }

    #[test]
    fn images_keep_only_float_alignments() {
        for align in ["left", " RIGHT "] {
            let out = sanitize(&format!(
                r#"<img src="https://e.com/a.png" align="{align}">"#
            ));
            let canonical = align.trim().to_ascii_lowercase();
            assert!(
                out.contains(&format!(r#"align="{canonical}""#)),
                "{align}: {out}"
            );
        }
        // Vertical alignments (and `center`, which isn't one for images) go.
        for align in ["center", "middle", "absmiddle", "top"] {
            let out = sanitize(&format!(
                r#"<img src="https://e.com/a.png" align="{align}">"#
            ));
            assert!(!out.contains("align"), "{align}: {out}");
        }
    }

    #[test]
    fn surviving_align_is_always_canonical() {
        // The CSS that gives `align` its effect matches the exact token, so a
        // padded/uppercase/entity-obfuscated value must be rewritten, not just
        // accepted — otherwise the cell renders unaligned despite the attribute.
        for raw in [r#" CENTER "#, "Center", "&#99;enter"] {
            let out = sanitize(&format!(
                "<table><tr><td align=\"{raw}\">x</td></tr></table>"
            ));
            assert!(out.contains(r#"<td align="center">x</td>"#), "{raw}: {out}");
        }
        let once = sanitize(r#"<table><tr><td align=" CENTER ">x</td></tr></table>"#);
        assert_eq!(sanitize(&once), once);
    }

    #[test]
    fn data_attributes_kept() {
        assert_eq!(
            sanitize(r#"<p data-para-id="7" bogus="1">x</p>"#),
            r#"<p data-para-id="7">x</p>"#
        );
    }

    #[test]
    fn stray_end_tags_are_dropped_like_their_start_tags() {
        // A stray `</body>`/`</html>` used to survive and truncate every
        // server-side tree build of the output (issue #1455).
        assert_eq!(
            sanitize("<p>a</p></body><p>b</p></html><p>c</p>"),
            "<p>a</p><p>b</p><p>c</p>"
        );
        // Case-insensitive, and trailing whitespace is still a bare end tag.
        assert_eq!(sanitize("<p>a</p></BODY  ><p>b</p>"), "<p>a</p><p>b</p>");
        // Unpaired end tags for elements the main pass drops with their content
        // are stray too — a real `<script>` leaves no end tag behind.
        assert_eq!(sanitize("<p>a</p></script><p>b</p>"), "<p>a</p><p>b</p>");
        assert_eq!(sanitize("<p>a</p></custom><p>b</p>"), "<p>a</p><p>b</p>");
        // So are allow-listed ones: only end tags for elements we wrote exist.
        assert_eq!(sanitize("<p>a</p></div><p>b</p>"), "<p>a</p><p>b</p>");
    }

    #[test]
    fn end_tag_shaped_text_inside_markup_is_left_alone() {
        // A `</body>` that is not an end tag at all is text, kept (escaped).
        assert_eq!(
            sanitize("<p title=\"</body>\">a</p>"),
            "<p title=\"&lt;/body&gt;\">a</p>"
        );
        // Inside a raw-text element the "tags" are text — including a
        // self-closed `iframe`, since an HTML element ignores the `/` and opens
        // the raw-text run anyway. An embed keeps none of it.
        for open in [
            r#"<iframe src="https://www.youtube.com/embed/abc123">"#,
            r#"<iframe src="https://www.youtube.com/embed/abc123"/>"#,
        ] {
            let out = sanitize(&format!("{open}</body><p>fallback</p></iframe>after"));
            assert!(out.ends_with("></iframe>after"), "{out}");
            assert!(!out.contains("fallback"), "{out}");
        }
    }

    #[test]
    fn deletions_cannot_change_how_the_rest_tokenizes() {
        // Each was a working injection against the lol_html pass, which kept
        // input bytes that then tokenized differently around its deletions.
        let iframe = r#"<iframe src="https://www.youtube.com/embed/abc123">"#;
        let payload = "<img src=x onerror=alert(1)>";
        for html in [
            // A lone `<` joining the next tag's name once the tag between goes.
            "<<foo>img src=x onerror=alert(1)>".to_string(),
            "<<!--c-->img src=x onerror=alert(1)>".to_string(),
            // A dropped `</math>` (lol_html deletes the end tag that pops an
            // unclosed removed element) or a dropped MathML breakout leaving the
            // browser in MathML, where an iframe's content is markup.
            format!("<math><annotation>x</math>{iframe}{payload}</iframe>"),
            format!("<math><blink>x</math>{iframe}{payload}</iframe>"),
            format!("<math><center>x{iframe}{payload}</iframe>"),
            // Untouched markup lol_html itself places in the wrong namespace:
            // `</p>` breaks out of both `<math>`s in a browser, so the CDATA is
            // a bogus comment ending at its first `>`.
            format!("<math><math></p><![CDATA[>{payload}]]>"),
        ] {
            let out = sanitize(&html);
            assert!(disallowed_markup(&out).is_none(), "{html}\n=> {out}");
        }
        // The escape changes nothing a reader sees.
        assert_eq!(sanitize("<p>a << b</p>"), "<p>a &lt;&lt; b</p>");
    }

    #[test]
    fn an_iframe_closes_itself_whatever_happens_to_its_end_tag() {
        // `<foo>` is unwrapped, taking the `</iframe>` that pops it. Inside a
        // `<math>` the browser has left (by breakout, or because the `<math>`
        // start tag was removed) but lol_html hasn't, the browser then read
        // the iframe's raw text on to the `</iframe>` in the title.
        let payload = concat!(
            r#"<iframe src="https://www.youtube.com/embed/abc123"><foo></iframe>"#,
            r#"<a title="</iframe><img src=q onerror=alert(1)>">"#,
        );
        // Self-closed, which lol_html takes literally in MathML.
        let self_closed = r#"<math><math></p><iframe src="https://www.youtube.com/embed/abc123"/><a title="</iframe><img src=q onerror=alert(1)>">"#;
        let out = crate::sanitize_entry_html(self_closed, &mut Vec::new()).unwrap();
        assert_eq!(disallowed_markup_even_if_appended_to(&out), None, "{out}");
        assert!(crate::sanitize_entry_html(
            r#"<math><iframe src="https://www.youtube.com/embed/abc123"/></math>"#,
            &mut Vec::new()
        )
        .is_ok());
        for prefix in ["<math><math></p>", "<math =x>"] {
            let input = format!("{prefix}{payload}");
            let out = crate::sanitize_entry_html(&input, &mut Vec::new()).unwrap();
            assert_eq!(disallowed_markup_even_if_appended_to(&out), None, "{out}");
        }
    }

    #[test]
    fn an_equals_named_attribute_cannot_carry_the_next_one() {
        // lol_html couldn't remove an attribute named `=…` (#1637), and
        // re-serializing the tag made it the value of the attribute before it,
        // so the next attribute's text went live (#2446).
        for (input, text) in [
            ("<p =onclick=alert(1)>t</p>", "t"),
            (r#"<img src=x data-a/=" title="z onerror=alert(1) z">"#, ""),
            (
                r#"<a href="https://e.com" data-a/=" title="z onclick=alert(1) z">x</a>"#,
                "x",
            ),
            (
                r#"<input type=checkbox checked/=" title="z onclick=alert(1) z">"#,
                "",
            ),
            (
                r#"<iframe src="https://www.youtube.com/embed/abc123" width /=" title="z onload=alert(1) z"></iframe>"#,
                "",
            ),
            ("<math =x><mi>x</mi></math>y", "y"),
        ] {
            let out = sanitize(input);
            assert_eq!(
                disallowed_markup_even_if_appended_to(&out),
                None,
                "{input} -> {out}"
            );
            assert!(out.contains(text), "{input} -> {out}");
        }
    }

    #[test]
    fn a_tag_cut_off_by_the_end_of_input_is_dropped() {
        // Inert alone, but live once anything is appended after it.
        assert_eq!(
            sanitize("<p>x</p><img src=x onerror=alert(1)//"),
            "<p>x</p>"
        );
        assert_eq!(
            sanitize(r#"<p>x</p><a href="javascript:alert(1)" "#),
            "<p>x</p>"
        );
        assert_eq!(sanitize("<p>x</p>trailing text"), "<p>x</p>trailing text");
    }

    /// Why `html`, as a browser parses it, is not something the allow-list
    /// would have let through — or None if it is. The transforms' own
    /// attributes (iframe embeds, task-list checkboxes) are allowed by
    /// construction, not by `attr_allowed`. `svg` admits reinserted inline SVG,
    /// which the pass alone never outputs.
    /// A `target`/`rel` the sanitizer didn't force: they may only appear on an
    /// `<a>`, together, as exactly our pair. Checked apart from the allow-lists,
    /// so re-allowing a source value there can't also relax this check.
    fn unforced_link_attr(tag: &str, el: &scraper::node::Element) -> Option<String> {
        let target = el.attr("target");
        let rel = el.attr("rel");
        if target.is_none() && rel.is_none() {
            return None;
        }
        let forced = tag == "a" && target == Some("_blank") && rel == Some("noopener noreferrer");
        (!forced).then(|| format!("{tag} target={target:?} rel={rel:?}"))
    }

    fn disallowed_markup(html: &str) -> Option<String> {
        use html5ever::ns;
        for node in scraper::Html::parse_fragment(html).tree.nodes() {
            let Some(el) = node.value().as_element() else {
                continue;
            };
            let tag = el.name();
            // SVG has its own allow-list (`allowlist.rs`). Inside `<math>` a
            // browser parses it as MathML, under a MathML `<svg>`.
            let is_svg = el.name.ns == ns!(svg)
                || (el.name.ns == ns!(mathml)
                    && node
                        .ancestors()
                        .chain(std::iter::once(node))
                        .filter_map(|n| n.value().as_element())
                        .any(|e| e.name.ns == ns!(mathml) && e.name() == "svg"));
            if is_svg {
                let lower = tag.to_ascii_lowercase();
                if !crate::allowlist::ALLOWED_SVG_TAGS.contains(&lower.as_str()) {
                    return Some(format!("<svg:{tag}>"));
                }
                if let Some(bad) = unforced_link_attr(tag, el) {
                    return Some(format!("<svg:{bad}>"));
                }
                for (attr, value) in el.attrs() {
                    let scheme = crate::urls::url_scheme(value);
                    let bad_url = matches!(attr, "href" | "xlink:href")
                        && scheme.as_deref().is_some_and(|s| {
                            !matches!(s, "http" | "https" | "mailto" | "tel")
                                && !crate::urls::is_data_image(value)
                        });
                    if attr.to_ascii_lowercase().starts_with("on") || attr == "class" || bad_url {
                        return Some(format!("<svg:{tag} {attr}={value:?}>"));
                    }
                }
                continue;
            }
            // `parse_fragment`'s own wrappers (their attributes are still
            // checked below).
            if !crate::allowlist::HTML_TAGS.contains(&tag)
                && !crate::allowlist::MATHML_TAGS.contains(&tag)
                && !matches!(tag, "html" | "body")
            {
                return Some(format!("<{tag}>"));
            }
            if let Some(bad) = unforced_link_attr(tag, el) {
                return Some(format!("<{bad}>"));
            }
            for (attr, value) in el.attrs() {
                if matches!(attr, "target" | "rel") {
                    continue;
                }
                let allowed = attr_allowed(tag, attr)
                    || (tag == "iframe"
                        && matches!(
                            attr,
                            "src"
                                | "sandbox"
                                | "allow"
                                | "allowfullscreen"
                                | "loading"
                                | "width"
                                | "height"
                        ))
                    || (tag == "input" && matches!(attr, "type" | "checked" | "disabled"));
                if !allowed {
                    return Some(format!("<{tag} {attr}>"));
                }
                if attr == "class"
                    && crate::classes::filter_classes(value).as_deref() != Some(value)
                {
                    return Some(format!("<{tag} class={value:?}>"));
                }
                if let Some(schemes) = url_schemes_for(tag, attr) {
                    if !is_image_url_allowed(value, schemes) {
                        return Some(format!("<{tag} {attr}={value:?}>"));
                    }
                }
            }
        }
        None
    }

    /// [`disallowed_markup`] of `html` alone and with markup after it. Output
    /// gets concatenated (feed-reader API clients wrap it in their own
    /// templates), so it must not end partway through a tag that whatever
    /// follows would complete: `"'>` closes a tag from any tag state.
    fn disallowed_markup_even_if_appended_to(html: &str) -> Option<String> {
        disallowed_markup(html).or_else(|| disallowed_markup(&format!("{html}\"'>")))
    }

    #[test]
    fn pipeline_output_parses_to_allow_listed_markup_only() {
        // Generated fragments, parsed as a browser would, contain only
        // allow-listed markup, whole pipeline included (MathJax containers are
        // converted and fed back through the pass).
        const PIECES: &[&str] = &[
            r#"<a href="/x" target=_blank>"#,
            r#"<a href="/x" target=_blank rel=opener>"#,
            r#"<a href="https://e.com" target=_top rel=opener>"#,
            r#"<svg><a href="/\x" target="_blank" rel="opener"><text>t</text></a></svg>"#,
            "<",
            ">",
            "\"",
            " x=\"",
            "a",
            "<p>",
            "<foo>",
            "<!--c-->",
            "<math>",
            "</math>",
            "<![CDATA[",
            "]]>",
            r#"<svg class="fixed"><a class="absolute inset-0" href="https://e.com">x</a></svg>"#,
            "<svg></svg>",
            "<svg><text>t</text></svg>",
            "<svg><title>t</title></svg>",
            "<svg><desc><img src=q onerror=alert(1)></desc></svg>",
            "<svg>",
            "</svg>",
            r#"<mjx-container class="MathJax"><mjx-math><mjx-mi><mjx-c class="mjx-c1D465"></mjx-c></mjx-mi></mjx-math></mjx-container>"#,
            "<mjx-container>",
            r#"<img src="/api/mathImage?tex=%5Cbadcmd%7B%3Cstyle%3E%7D">"#,
            r#"<img src="https://www.lesswrong.com/api/mathImage?tex=x%3Cy&display=1">"#,
            "<img src=q onerror=alert(1)>",
            "img src=q onerror=alert(1)>",
            r#"<iframe src="https://www.youtube.com/embed/abc123">"#,
            "</iframe>",
            "<style>",
            // SVG reinserted inside `<math>` is parsed as MathML, where a
            // breakout would drop the rest into HTML.
            "<font color=red>",
            r#"<svg><desc><font color=red></font></desc><image name="x" href="https://e.com/a.png"></image></svg>"#,
            "/",
            "=",
            " ",
            "</p>",
            "</foo>",
            r#"<p class="fixed footnote-content" class="absolute katex-html">"#,
            r#"<p class=" katex-html  hidden ">"#,
            "<!doctype html>",
            "<center>",
            "<mi>",
            "</mi>",
            "<mtext>",
            "<annotation>",
            "</annotation>",
            r#"<annotation-xml encoding="text/html">"#,
            "</annotation-xml>",
            "<table>",
            "<script>alert(1)</script>",
            "<title>",
            "</title>",
            "a href=javascript:alert(1)>",
            r#"<img src=q alt /=" title="x onerror=alert(1) ">"#,
            "<math =x>",
            "<mi =x>",
            "<mtext =x>",
            "<p =x>",
            "<math><math></p>",
            r#"<a title="</iframe><img src=q onerror=alert(1)>">"#,
            "<mjx-container/>",
            r#"<mjx-container><mjx-math><a href="/x">"#,
            "<!-- x",
            "<table><p>",
            "<table><tr>",
            "<li><table><li>",
        ];
        let mut seed = 0x0DDB_1A5E_5BAD_5EEDu64;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963);
            (seed >> 33) as usize
        };
        let mut sanitized = 0usize;
        for _ in 0..30_000 {
            let input: String = (0..2 + next() % 8)
                .map(|_| PIECES[next() % PIECES.len()])
                .collect();
            let Ok(out) = crate::sanitize_entry_html(&input, &mut Vec::new()) else {
                continue;
            };
            sanitized += 1;
            if let Some(bad) = disallowed_markup_even_if_appended_to(&out) {
                panic!("output parses to {bad}\n  in : {input:?}\n  out: {out:?}");
            }
        }
        assert!(sanitized > 25_000, "only {sanitized} inputs were sanitized");
    }

    /// Where the deep-markup fuzz worker records the case it is about to run,
    /// so the parent can report the input that killed it.
    const FUZZ_CASE_FILE_ENV: &str = "SANITIZER_FUZZ_CASE_FILE";

    #[test]
    fn pipeline_survives_deep_and_repeated_markup() {
        // The generators above build short inputs, which can't reach the bugs
        // that take the process down rather than fail an assertion: a stack
        // overflow is a SIGSEGV, not a panic, and would kill the test runner
        // with no word of which input did it. So the cases run in a child
        // process (this test binary, re-run on the ignored worker below), and a
        // crash is reported here with the input that caused it.
        let case_file =
            std::env::temp_dir().join(format!("sanitizer-fuzz-case-{}.html", std::process::id()));
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "sanitize::tests::deep_markup_fuzz_worker",
                "--ignored",
                "--nocapture",
            ])
            .env(FUZZ_CASE_FILE_ENV, &case_file)
            .output()
            .unwrap();
        let case = std::fs::read_to_string(&case_file).unwrap_or_default();
        let _ = std::fs::remove_file(&case_file);
        let stdout = String::from_utf8_lossy(&output.stdout);
        // "1 passed", not just success: a filtered-out worker passes vacuously.
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "worker failed ({}) on {} bytes: {:?}\n{}{}",
            output.status,
            case.len(),
            &case[..case.len().min(400)],
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    #[ignore = "run in a child process by pipeline_survives_deep_and_repeated_markup"]
    fn deep_markup_fuzz_worker() {
        // Pieces that each recursive or quadratic path has tripped on, repeated
        // up to well past MAX_DOM_DEPTH, between payloads whose survival the
        // oracle would notice.
        const REPEATED: &[&str] = &[
            "<mjx-container/>",
            r#"<img src="/api/mathImage?tex=%7B%5Cfrac%7B1%7D%7Bx">"#,
            "<table><p>",
            "<g>",
            "<svg>",
            "<svg><g/></svg>",
            "<mjx-mrow>",
            "<mjx-container>",
            "<mjx-container><mjx-math>",
            "<math>",
            "<mrow>",
            "<div>",
            "<b>",
            "<table>",
            "<select>",
            "<foo>",
            "</p>",
            "<",
        ];
        const PIECES: &[&str] = &[
            "a",
            "<p>",
            "</svg>",
            "</math>",
            "<mjx-math>",
            "<mjx-mi><mjx-c class=\"mjx-c1D465\"></mjx-c></mjx-mi>",
            "<svg><desc><img src=q onerror=alert(1)></desc></svg>",
            "<img src=q onerror=alert(1)>",
            "<a href=javascript:alert(1)>x</a>",
            "<script>alert(1)</script>",
            "<style>",
            "<xmp>",
            r#"<iframe src="https://www.youtube.com/embed/abc123">"#,
            "</iframe>",
        ];
        // Run in-process (e.g. by `--include-ignored`), a crash would take the
        // runner down — the very thing the parent exists to prevent.
        let Some(case_file) = std::env::var_os(FUZZ_CASE_FILE_ENV) else {
            return;
        };
        // Node runs the sanitizer on 8 MB stacks (main thread and libuv pool),
        // not the test harness's 2 MB.
        std::thread::Builder::new()
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let mut seed = 0xC0FF_EE15_DEAD_BEEFu64;
                let mut next = move || {
                    seed = seed
                        .wrapping_mul(6_364_136_223_846_793_005)
                        .wrapping_add(1_442_695_040_888_963);
                    (seed >> 33) as usize
                };
                let max_repeat = 4 * crate::limits::MAX_DOM_DEPTH;
                for _ in 0..400 {
                    let mut input = String::new();
                    for _ in 0..1 + next() % 4 {
                        input.push_str(PIECES[next() % PIECES.len()]);
                        let piece = REPEATED[next() % REPEATED.len()];
                        // Half the runs straddle the depth limit, half go past it.
                        let count = if next() % 2 == 0 {
                            crate::limits::MAX_DOM_DEPTH - 8 + next() % 16
                        } else {
                            next() % max_repeat
                        };
                        input.push_str(&piece.repeat(count));
                        input.push_str(PIECES[next() % PIECES.len()]);
                    }
                    std::fs::write(&case_file, &input).unwrap();
                    // A refusal serves nothing, so only crashes and output fail.
                    let Ok(out) = crate::sanitize_entry_html(&input, &mut Vec::new()) else {
                        continue;
                    };
                    if let Some(bad) = disallowed_markup_even_if_appended_to(&out) {
                        panic!("output parses to {bad}\n  in : {input:?}\n  out: {out:?}");
                    }
                }
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn aria_and_role_attributes_kept() {
        // ARIA hooks are inert and required for assistive tech (e.g. footnotes).
        assert_eq!(
            sanitize(
                r#"<ol role="doc-endnotes"><li role="doc-endnote" aria-label="Footnote 1">x</li></ol>"#
            ),
            r#"<ol role="doc-endnotes"><li role="doc-endnote" aria-label="Footnote 1">x</li></ol>"#
        );
    }

    /// Every attribute a browser would see on the output, by element.
    fn parsed_attrs(html: &str) -> Vec<(String, String, String)> {
        let doc = scraper::Html::parse_fragment(html);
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
            "<p>&lt;img src=x onerror=alert(1)</body>&gt;</p>",
        ] {
            {
                let out = sanitize(input);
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
        let out = sanitize(r#"<p title="a<b>&quot;c" data-x='>'>x &lt; y <![CDATA[z]]></p>"#);
        assert_eq!(
            out,
            r#"<p title="a&lt;b&gt;&quot;c" data-x="&gt;">x &lt; y </p>"#
        );
    }

    #[test]
    fn urls_are_checked_on_every_element_that_carries_them() {
        let out = sanitize(
            r#"<svg><a href="javascript:alert(1)">x</a><a xlink:href="javascript:alert(1)">y</a><image href="data:text/html,x"/></svg>"#,
        );
        assert!(!out.contains("javascript"), "{out}");
        assert!(!out.contains("data:text"), "{out}");
    }

    #[test]
    fn name_is_namespaced_in_every_namespace() {
        // An SVG `<a name>` that a browser puts in HTML would clobber `window`.
        let out = sanitize(r#"<svg><a name="x">y</a></svg>"#);
        assert!(out.contains(r#"name="uc-x""#), "{out}");
    }

    #[test]
    fn a_dropped_region_ends_only_at_its_own_end_tag() {
        // draw.io exports: HTML labels in a dropped foreignObject, then SVG.
        let out = sanitize(
            "<div><svg><switch><foreignObject><div><div>A</div></div></foreignObject>\
             <text>A</text></switch><rect width=\"1\"/></svg><p>after</p></div>",
        );
        assert_eq!(
            out,
            "<div><svg><switch><text>A</text></switch><rect width=\"1\"></rect></svg>\
             <p>after</p></div>"
        );
        assert_eq!(
            sanitize(
                "<svg><g transform=\"scale(2)\"><foo><g></g></foo><circle r=\"5\"/></g></svg>"
            ),
            "<svg><g transform=\"scale(2)\"><circle r=\"5\"></circle></g></svg>"
        );
        // An unclosed option still ends with the element around it.
        assert_eq!(sanitize("<div><option>a<option>b</div>c"), "<div></div>c");
        // A second `<select>` is parsed as `</select>`.
        assert_eq!(sanitize("<select><select><p>after</p>"), "<p>after</p>");
    }

    #[test]
    fn data_attribute_names_are_plain() {
        let out = sanitize(r#"<p data-a<img="x" data-ok="y">t</p>"#);
        assert_eq!(out, r#"<p data-ok="y">t</p>"#);
    }

    #[test]
    fn deep_nesting_is_unwrapped_not_refused() {
        let input = format!("{}x{}", "<div>".repeat(5000), "</div>".repeat(5000));
        let out = sanitize(&input);
        assert_eq!(out.matches("<div>").count(), MAX_DOM_DEPTH);
        assert!(out.contains('x'));
    }

    #[test]
    fn formatting_is_reconstructed_where_a_browser_would() {
        assert_eq!(
            sanitize("<p><i>a</p><p>b</i>c</p>"),
            "<p><i>a</i></p><p><i>b</i>c</p>"
        );
        // Not into table structure, where only cells may follow.
        assert_eq!(
            sanitize("<a>x<table> <tr><td>y</table></a>"),
            "<a>x <table><tbody><tr><td>y</td></tr></tbody></table></a>"
        );
        assert_eq!(
            sanitize("<ul><li><b>a</li><li>b</b>c</li></ul>"),
            "<ul><li><b>a</b></li><li><b>b</b>c</li></ul>"
        );
    }

    #[test]
    fn content_before_a_tables_first_row_goes_before_the_table() {
        // Where a browser foster-parents it (narration numbers it there too).
        assert_eq!(
            sanitize("<table><div>Hoisted</div><tr><td>A</td></tr></table>"),
            "<div>Hoisted</div><table><tbody><tr><td>A</td></tr></tbody></table>"
        );
        assert_eq!(sanitize("<table>x</table>"), "x<table></table>");
        // Table structure closes what went before the table.
        assert_eq!(
            sanitize("<table><p>a<tr><td>b</table>"),
            "<p>a</p><table><tbody><tr><td>b</td></tr></tbody></table>"
        );
        // After a row it's too late: it gets a cell of its own.
        assert_eq!(
            sanitize("<table><tr><td>A</td></tr>x</table>"),
            "<table><tbody><tr><td>A</td></tr><tr><td>x</td></tr></tbody></table>"
        );
    }

    #[test]
    fn mathjax_containers_end_where_their_markup_does() {
        let x = r#"<mjx-mi><mjx-c class="mjx-c1D465"></mjx-c></mjx-mi>"#;
        // A self-closed container (`/>` means nothing in HTML) once looped
        // forever by feeding itself back in.
        assert_eq!(
            sanitize("<p>See <mjx-container/> here</p>"),
            "<p>See  here</p>"
        );
        // `\href` puts an `<a>` inside `mjx-math`; the math after it stays.
        let out = sanitize(&format!(
            r#"<mjx-container><mjx-math>{x}<a href="/y">{x}</a><mjx-mn><mjx-c class="mjx-c31"></mjx-c></mjx-mn></mjx-math></mjx-container> B"#
        ));
        assert!(out.contains("<mn>1</mn>"), "{out}");
        assert!(out.ends_with("</math> B"), "{out}");
        // An unclosed container at the end of input keeps its math, however
        // the input ends.
        // Nor does an unclosed container lose what it absorbed.
        let out = sanitize(&format!(
            "<mjx-container><mjx-math>{x}<p>A</p></mjx-assistive-mml><p>B</p>"
        ));
        assert!(out.contains('A') && out.contains('B'), "{out}");
        for tail in ["<!-- truncated", "<b", r#"<mjx-x title="abc"#] {
            let out = sanitize(&format!(
                "<p>a<mjx-container><mjx-math>{x}</mjx-math>{tail}"
            ));
            assert!(out.contains("<mi>𝑥</mi>"), "{tail}: {out}");
        }
    }

    #[test]
    fn misnested_content_before_a_table_stays_well_formed() {
        // Found by review: hoisted content sat above the table on our stack
        // while the output had no table between them.
        for input in [
            "<a href=https://e.com><table><p>link text<tr><td>c</td></tr></table>",
            "<b><table><pre>x</pre><tr><td>c</table>after",
            "<ul><li><table><li>x</table>",
        ] {
            let once = sanitize(input);
            assert_eq!(sanitize(&once), once, "{input}");
            assert!(!once.contains("<li><li>"), "{once}");
        }
    }

    #[test]
    fn a_table_waiting_for_its_first_row_is_kept() {
        // Its end tag ends a dropped region inside it.
        assert_eq!(
            sanitize("<table><select></table><p>visible</p>"),
            "<table></table><p>visible</p>"
        );
        // A browser ignores end tags for what was open before the table.
        assert_eq!(
            sanitize("<b><table>x</b><tr><td>y</table>"),
            "<b>x<table><tbody><tr><td>y</td></tr></tbody></table></b>"
        );
        // A table never opens inside a `<p>`.
        let out = sanitize("<p><a href=x><math><mi><table><a href=y>z<tr><td>c</table>after");
        assert_eq!(sanitize(&out), out);
        // Nor does deferring it lose a `<pre>`'s leading blank line (parsing
        // drops the first of these newlines).
        assert!(
            sanitize("<pre><table>\n\nfoo<tr><td>c</table></pre>").starts_with("<pre>\n\n\nfoo")
        );
    }

    #[test]
    fn foreign_content_ends_where_a_browser_ends_it() {
        assert_eq!(sanitize("<svg></p>visible"), "<svg></svg>visible");
        assert_eq!(
            sanitize("<ruby><li><rt>x</rt></ruby>"),
            "<ruby><li></li><rt>x</rt></ruby>"
        );
    }

    #[test]
    fn formatting_reopens_as_it_was_open() {
        // A link around a block stays around it.
        assert_eq!(
            sanitize("<a href=/x><h2>Title</h2></a>"),
            "<a href=\"/x\"></a><h2><a href=\"/x\">Title</a></h2>"
        );
        // Outermost first, so attributes inherit as they did.
        assert_eq!(
            sanitize("<p><b lang=en><i lang=fr>a</p><p>b</i> c</b>"),
            "<p><b lang=\"en\"><i lang=\"fr\">a</i></b></p><p><b lang=\"en\"><i lang=\"fr\">b</i> c</b></p>"
        );
        // Two of the same stay two.
        assert_eq!(
            sanitize("<p><b><b>a</p><p>b</b> c</b>"),
            "<p><b><b>a</b></b></p><p><b><b>b</b> c</b></p>"
        );
    }

    #[test]
    fn what_ends_a_select_or_option_ends_its_dropped_region() {
        for input in [
            "<select><option>one</option><textarea></textarea><p>after</p>",
            "<select><option>one</option><input><p>after</p>",
            "<div><option>a<option>b</option><p>after</p></div>",
        ] {
            assert!(sanitize(input).contains("<p>after</p>"), "{input}");
        }
    }

    #[test]
    fn markup_unwrapped_in_an_svg_desc_cannot_close_the_svg() {
        assert_eq!(
            sanitize("<svg><desc><svg></svg></desc><rect width=10 /></svg>"),
            "<svg><desc></desc><rect width=\"10\"></rect></svg>"
        );
    }

    #[test]
    fn a_misnested_formatting_end_tag_leaves_the_block_whole() {
        // As the adoption agency does: the rest stays in the block, unbolded.
        assert_eq!(
            sanitize("<strong><p>Intro</strong> more</p><p>Next</p>"),
            "<strong></strong><p><strong>Intro</strong> more</p><p>Next</p>"
        );
        let out = sanitize("<a href=/p><div><h3>Title</h3></a><p>Summary</p></div><p>Next</p>");
        assert!(out.contains("<p>Summary</p></div><p>Next</p>"), "{out}");
        assert!(out.contains("<h3><a href=\"/p\">Title</a></h3>"), "{out}");
    }

    #[test]
    fn reopening_continues_past_one_spot_at_the_depth_cap() {
        let input = format!(
            "{}<p><i>a</p>{}z{}<p><u>x</p><p>y</p>",
            "<div>".repeat(300),
            "<div>".repeat(MAX_DOM_DEPTH - 300),
            "</div>".repeat(MAX_DOM_DEPTH)
        );
        assert!(sanitize(&input).ends_with("<p><u>y</u></p>"));
    }

    #[test]
    fn reconstruction_output_is_bounded_by_the_input() {
        let link = format!("<a href=\"https://e.com/{}\">", "x".repeat(2000));
        let input = format!("{link}{}", "<p>y</p>".repeat(20_000));
        let out = sanitize(&input);
        assert!(
            out.len() < 3 * input.len(),
            "{} vs {}",
            out.len(),
            input.len()
        );
    }

    #[test]
    fn preserves_camel_case_attributes() {
        let out = sanitize(r#"<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>"#);
        assert!(out.contains(r#"viewBox="0 0 10 10""#), "{out}");
        assert!(out.contains("<circle"));
    }

    #[test]
    fn case_folded_input_is_adjusted_back() {
        // Browsers adjust known SVG attributes/tags to canonical case; the
        // html5ever foreign-content parse does the same.
        let out = sanitize(r#"<svg viewbox="0 0 10 10"><lineargradient id="g"/></svg>"#);
        assert!(out.contains(r#"viewBox="0 0 10 10""#), "{out}");
        assert!(out.contains("<linearGradient"), "{out}");
    }

    #[test]
    fn drops_script_and_event_handlers() {
        let out = sanitize(
            r#"<svg onload="alert(1)"><script>alert(1)</script><circle onclick="x" r="1"/></svg>"#,
        );
        assert!(!out.contains("script"), "{out}");
        assert!(!out.contains("onload"), "{out}");
        assert!(!out.contains("onclick"), "{out}");
        assert!(out.contains("<circle r=\"1\"></circle>"), "{out}");
    }

    #[test]
    fn drops_foreign_object_subtree() {
        let out = sanitize(
            r#"<svg><foreignObject><img src="x" onerror="alert(1)"></foreignObject><rect width="5"/></svg>"#,
        );
        assert!(!out.to_lowercase().contains("foreignobject"), "{out}");
        assert!(!out.contains("img"), "{out}");
        assert!(out.contains("<rect width=\"5\"></rect>"), "{out}");
    }

    #[test]
    fn svg_source_target_and_rel_never_survive() {
        assert_eq!(
            sanitize(
                r##"<svg><a href="#x" target="_blank" rel="opener"><text>in</text></a><a href="/\x" target="_self" rel="opener"><text>out</text></a></svg>"##
            ),
            r##"<svg><a href="#uc-x"><text>in</text></a><a href="/\x" target="_blank" rel="noopener noreferrer"><text>out</text></a></svg>"##
        );
    }

    #[test]
    fn href_rules_per_element() {
        let out = sanitize(
            r#"<svg><a href="javascript:alert(1)"><text>bad</text></a><a href="https://x.com"><text>ok</text></a><linearGradient href="https://evil.com/g"/><image href="data:image/png;base64,AA=="/></svg>"#,
        );
        assert!(!out.contains("javascript:"), "{out}");
        assert!(out.contains(r#"href="https://x.com""#), "{out}");
        assert!(out.contains(r#"rel="noopener noreferrer""#), "{out}");
        // Non-image/non-a href must be a #fragment ref.
        assert!(!out.contains("evil.com"), "{out}");
        assert!(out.contains("data:image/png"), "{out}");
    }

    #[test]
    fn only_svg_namespace_elements_are_emitted() {
        // Under `<desc>` these are HTML elements (`<image>` becomes `<img>`).
        let out = sanitize(
            r#"<svg><desc><font color="red">t</font><image name="getElementById"/><a href="https://x.com">l</a></desc><rect width="1"/></svg>"#,
        );
        assert!(!out.contains("font"), "{out}");
        assert!(!out.contains("getElementById"), "{out}");
        assert!(!out.contains("<a"), "{out}");
        assert!(out.contains(r#"<rect width="1"></rect>"#), "{out}");
    }

    #[test]
    fn deeply_but_legitimately_nested_svg_still_round_trips() {
        // The guard must not clip real (merely group-heavy) illustrations: a
        // tree that fits under MAX_DOM_DEPTH is emitted in full. 100 levels is
        // already far past anything real; the debug build's fat frames keep
        // these tests off the limit itself (see the margin note in limits.rs).
        let levels = 100;
        let deep = format!(
            "<svg>{}<circle r=\"1\"/>{}</svg>",
            "<g>".repeat(levels),
            "</g>".repeat(levels)
        );
        let out = sanitize(&deep);
        assert_eq!(
            out.matches("<g").count(),
            levels,
            "{}",
            &out[..out.len().min(200)]
        );
        assert!(out.contains("<circle r=\"1\"></circle>"), "{out}");
    }

    // Namespacing tests use escaped strings rather than `r#"…"#`: the literals
    // contain `"#`, which closes a single-hash raw string early.

    #[test]
    fn namespaces_ids_with_their_paint_references() {
        // A gradient is reached by `url(#id)`; if the id moves and the funcIRI
        // doesn't, the shape renders unpainted.
        let out = sanitize(concat!(
            "<svg><defs><linearGradient id=\"g\"><stop stop-color=\"red\"/></linearGradient>",
            "<clipPath id=\"c\"><rect/></clipPath></defs>",
            "<rect fill=\"url(#g)\" clip-path=\"url(#c)\" stroke=\"url(#g)\"/></svg>"
        ));
        assert!(out.contains("id=\"uc-g\""), "{out}");
        assert!(out.contains("id=\"uc-c\""), "{out}");
        assert!(out.contains("fill=\"url(#uc-g)\""), "{out}");
        assert!(out.contains("clip-path=\"url(#uc-c)\""), "{out}");
        assert!(out.contains("stroke=\"url(#uc-g)\""), "{out}");
        assert!(!out.contains("url(#g)"), "{out}");
    }

    #[test]
    fn namespaces_mask_filter_and_template_references() {
        let out = sanitize(concat!(
            "<svg><defs><mask id=\"m\"><rect/></mask>",
            "<filter id=\"f\"><feGaussianBlur in=\"SourceGraphic\"/></filter>",
            "<symbol id=\"s\"><circle/></symbol></defs>",
            "<g mask=\"url(#m)\" filter=\"url(#f)\"><text href=\"#s\">x</text></g></svg>"
        ));
        assert!(out.contains("mask=\"url(#uc-m)\""), "{out}");
        assert!(out.contains("filter=\"url(#uc-f)\""), "{out}");
        assert!(out.contains("id=\"uc-s\""), "{out}");
        assert!(out.contains("href=\"#uc-s\""), "{out}");
        // Filter primitives' `in` names a value inside the filter, not a
        // document id, so it must keep its original value.
        assert!(out.contains("in=\"SourceGraphic\""), "{out}");
    }

    #[test]
    fn namespaces_every_func_iri_attribute() {
        // Driven off the constant so a typo in an entry can't ship silently.
        for attr in SVG_FUNC_IRI_ATTRS {
            let out = sanitize(&format!("<svg><rect {attr}=\"url(#g)\"/></svg>"));
            assert!(
                out.contains(&format!("{attr}=\"url(#uc-g)\"")),
                "{attr} not namespaced: {out}"
            );
        }
    }

    #[test]
    fn namespaces_the_legacy_xlink_href_form() {
        // Older SVG in the wild references templates via xlink:href.
        let out = sanitize(concat!(
            "<svg><defs><symbol id=\"s\"><circle/></symbol></defs>",
            "<text xlink:href=\"#s\">x</text></svg>"
        ));
        assert!(out.contains("id=\"uc-s\""), "{out}");
        assert!(out.contains("xlink:href=\"#uc-s\""), "{out}");
    }

    #[test]
    fn matches_url_case_insensitively() {
        // `url(` is a CSS function token; `URL(#g)` left unrewritten would point
        // at the pre-rename id and the shape would render unpainted.
        let out = sanitize("<svg><linearGradient id=\"g\"/><rect fill=\"URL(#g)\"/></svg>");
        assert!(out.contains("id=\"uc-g\""), "{out}");
        assert!(out.contains("fill=\"URL(#uc-g)\""), "{out}");
    }

    #[test]
    fn leaves_filter_primitive_value_names_alone() {
        // `in`/`in2`/`result` name values within one filter, not document ids.
        let out = sanitize(concat!(
            "<svg><filter id=\"f\"><feGaussianBlur in=\"SourceGraphic\" result=\"blur\"/>",
            "<feBlend in=\"blur\" in2=\"SourceGraphic\"/></filter></svg>"
        ));
        assert!(out.contains("result=\"blur\""), "{out}");
        assert!(out.contains("in=\"blur\""), "{out}");
        assert!(out.contains("in2=\"SourceGraphic\""), "{out}");
        assert!(!out.contains("uc-blur"), "{out}");
        assert!(!out.contains("uc-SourceGraphic"), "{out}");
    }

    #[test]
    fn leaves_non_reference_paint_values_alone() {
        let out = sanitize(
            "<svg><rect fill=\"#ff0000\" stroke=\"none\" clip-path=\"circle(50%)\"/></svg>",
        );
        assert!(out.contains("fill=\"#ff0000\""), "{out}");
        assert!(out.contains("stroke=\"none\""), "{out}");
        assert!(out.contains("clip-path=\"circle(50%)\""), "{out}");
    }
}
