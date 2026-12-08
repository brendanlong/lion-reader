//! The tree builder's nesting rules, restricted to the elements the pass keeps
//! (`sanitize.rs`). The pass applies them before writing anything, so the
//! output is well-formed: a
//! browser parsing it never reaches an implied end tag, foster parenting, the
//! adoption agency or a foreign-content breakout, and builds exactly the tree
//! our stack describes. None of this is load-bearing for safety; all of it is
//! for rendering what a browser would have rendered from the input, including
//! formatting it reopens across blocks (`<p><i>a</p><p>b` keeps `b` italic).
//!
//! Every lookup is O(1) through [`ScopeCache`], computed per frame on push, so
//! the pass stays linear however the stack is shaped.

use html5ever::LocalName;

use crate::limits::MAX_DOM_DEPTH;
use crate::sanitize::{FormattingSegment, Frame, Ns, PendingFormatting, ScopeCache, State};

fn is_heading(name: &str) -> bool {
    matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

fn is_special(ns: Ns, name: &str) -> bool {
    match ns {
        Ns::Html => matches!(
            name,
            "address"
                | "applet"
                | "area"
                | "article"
                | "aside"
                | "base"
                | "basefont"
                | "bgsound"
                | "blockquote"
                | "body"
                | "br"
                | "button"
                | "caption"
                | "center"
                | "col"
                | "colgroup"
                | "dd"
                | "details"
                | "dir"
                | "div"
                | "dl"
                | "dt"
                | "embed"
                | "fieldset"
                | "figcaption"
                | "figure"
                | "footer"
                | "form"
                | "frame"
                | "frameset"
                | "h1"
                | "h2"
                | "h3"
                | "h4"
                | "h5"
                | "h6"
                | "head"
                | "header"
                | "hgroup"
                | "hr"
                | "html"
                | "iframe"
                | "img"
                | "input"
                | "keygen"
                | "li"
                | "link"
                | "listing"
                | "main"
                | "marquee"
                | "menu"
                | "meta"
                | "nav"
                | "noembed"
                | "noframes"
                | "noscript"
                | "object"
                | "ol"
                | "p"
                | "param"
                | "plaintext"
                | "pre"
                | "script"
                | "search"
                | "section"
                | "select"
                | "source"
                | "style"
                | "summary"
                | "table"
                | "tbody"
                | "td"
                | "template"
                | "textarea"
                | "tfoot"
                | "th"
                | "thead"
                | "title"
                | "tr"
                | "track"
                | "ul"
                | "wbr"
                | "xmp"
        ),
        _ => is_scope_boundary(ns, name),
    }
}

fn is_scope_boundary(ns: Ns, name: &str) -> bool {
    match ns {
        Ns::Html => matches!(
            name,
            "applet"
                | "caption"
                | "html"
                | "table"
                | "td"
                | "th"
                | "marquee"
                | "object"
                | "template"
        ),
        Ns::MathMl => matches!(name, "mi" | "mo" | "mn" | "ms" | "mtext" | "annotation-xml"),
        Ns::Svg => matches!(name, "foreignobject" | "desc" | "title"),
    }
}

/// In-body start tags that first close an open `<p>` in button scope.
fn closes_p(name: &str) -> bool {
    is_heading(name)
        || matches!(
            name,
            "address"
                | "article"
                | "aside"
                | "blockquote"
                | "center"
                | "details"
                | "dialog"
                | "dir"
                | "div"
                | "dl"
                | "fieldset"
                | "figcaption"
                | "figure"
                | "footer"
                | "header"
                | "hgroup"
                | "main"
                | "menu"
                | "nav"
                | "ol"
                | "p"
                | "search"
                | "section"
                | "summary"
                | "ul"
                | "pre"
                | "listing"
                | "form"
                | "li"
                | "dd"
                | "dt"
                | "plaintext"
                | "table"
                | "hr"
                | "xmp"
        )
}

fn is_table_part(name: &str) -> bool {
    matches!(
        name,
        "caption" | "col" | "colgroup" | "tbody" | "td" | "tfoot" | "th" | "thead" | "tr"
    )
}

pub(crate) fn is_formatting(name: &str) -> bool {
    matches!(
        name,
        "a" | "b"
            | "big"
            | "code"
            | "em"
            | "font"
            | "i"
            | "nobr"
            | "s"
            | "small"
            | "strike"
            | "strong"
            | "tt"
            | "u"
    )
}

/// Start tags before which the tree builder reconstructs the active
/// formatting elements: everything but the block-level and table ones.
pub(crate) fn reconstructs_before(name: &str) -> bool {
    !(closes_p(name) || is_table_part(name) || name == "table")
}

pub(crate) fn is_html_whitespace(text: &str) -> bool {
    text.bytes()
        .all(|b| matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' '))
}

impl State {
    fn top_cache(&self) -> ScopeCache {
        self.stack.last().map(|f| f.cache).unwrap_or_default()
    }

    fn top_html_name(&self) -> Option<&str> {
        self.stack
            .last()
            .filter(|f| f.ns == Ns::Html)
            .map(|f| &*f.name)
    }

    pub(crate) fn scope_cache_for(&self, name: &str, ns: Ns, index: usize) -> ScopeCache {
        let parent = self.top_cache();
        let html = ns == Ns::Html;
        let is = |n: &str| html && name == n;
        let special = is_special(ns, name);
        let boundary = is_scope_boundary(ns, name);
        let pick = |hit: bool, stop: bool, inherited: Option<usize>| {
            if hit {
                Some(index)
            } else if stop {
                None
            } else {
                inherited
            }
        };
        ScopeCache {
            special: pick(special, false, parent.special),
            scope_boundary: pick(boundary, false, parent.scope_boundary),
            list_scope_boundary: pick(
                boundary || is("ol") || is("ul"),
                false,
                parent.list_scope_boundary,
            ),
            html: pick(html, false, parent.html),
            table: pick(is("table"), false, parent.table),
            p: pick(is("p"), boundary, parent.p),
            li: pick(
                is("li"),
                special && !(is("address") || is("div") || is("p")),
                parent.li,
            ),
            dd_dt: pick(
                is("dd") || is("dt"),
                special && !(is("address") || is("div") || is("p")),
                parent.dd_dt,
            ),
            heading: pick(html && is_heading(name), boundary, parent.heading),
            a: pick(is("a"), is("td") || is("th") || is("caption"), parent.a),
            cell_or_caption: pick(
                is("td") || is("th") || is("caption"),
                is("table"),
                parent.cell_or_caption,
            ),
        }
    }

    /// A `<table>`'s start tag waits for its first table part. Content before
    /// that goes before the table, where a browser foster-parents it, so the
    /// table stays off the stack meanwhile and that content nests where it
    /// lands. (Content after the first row gets an implied cell instead: it's
    /// too late to put it before the table.)
    pub(crate) fn defer_table(&mut self, start_tag: Box<str>) {
        self.deferred_table = Some((self.stack.len(), start_tag));
    }

    /// Write the deferred table's start tag where it waited, closing what
    /// went before it, as table structure does in a browser.
    fn open_deferred_table(&mut self) {
        let Some((depth, start)) = self.deferred_table.take() else {
            return;
        };
        self.pop_through(depth);
        // A table closes an open `<p>` (the start tag already did, but what
        // went before the table may have closed elements below it since).
        if let Some(p) = self.top_cache().p {
            self.pop_through(p);
        }
        self.out.push_str(&start);
        self.output_pre_fresh = false;
        self.push(LocalName::from("table"), Ns::Html, false);
    }

    /// `</table>` for a deferred table: an empty table. False if none.
    pub(crate) fn close_deferred_table(&mut self) -> bool {
        if self.deferred_table.is_none() {
            return false;
        }
        self.open_deferred_table();
        let index = self.stack.len() - 1;
        self.pop_through(index);
        true
    }

    /// About to pop the frame at `index`: if a deferred table waits above it,
    /// an end tag (or the end of input) ends that table here, empty, while an
    /// implied close carries it down to open at `index` instead.
    pub(crate) fn before_popping_below_deferred_table(&mut self, index: usize) {
        let Some((depth, _)) = &mut self.deferred_table else {
            return;
        };
        if *depth <= index {
            return;
        }
        if self.closing_explicitly {
            self.end_deferred_table();
        } else {
            *depth = index;
        }
    }

    /// Write a deferred table that never got a table part: empty.
    pub(crate) fn end_deferred_table(&mut self) {
        if let Some((_, start)) = self.deferred_table.take() {
            self.out.push_str(&start);
            self.out.push_str("</table>");
            self.output_pre_fresh = false;
        }
    }

    fn push_implied(&mut self, name: &str) {
        self.emit_raw_start(name, &[]);
        self.push(LocalName::from(name), Ns::Html, false);
    }

    /// Fill in the table structure a cell's content needs.
    fn imply_cell(&mut self) {
        loop {
            match self.top_html_name() {
                Some("table") => self.push_implied("tbody"),
                Some("tbody" | "thead" | "tfoot") => self.push_implied("tr"),
                Some("tr") => self.push_implied("td"),
                _ => return,
            }
        }
    }

    fn pop_above_table(&mut self) {
        if let Some(table) = self.top_cache().table {
            self.pop_through(table + 1);
        }
    }

    /// Make room for an HTML start tag `name` the way the tree builder would,
    /// emitting any end tags and implied elements. False when the browser
    /// would ignore the tag (a table part outside any table).
    pub(crate) fn place_html_start(&mut self, name: &str) -> bool {
        if is_table_part(name) || name == "table" {
            self.open_deferred_table();
        }
        loop {
            match self.top_html_name() {
                Some("table" | "tbody" | "thead" | "tfoot" | "tr") => {
                    let top = self.top_html_name().unwrap_or_default().to_string();
                    match name {
                        "caption" | "colgroup" | "tbody" | "thead" | "tfoot" => {
                            self.pop_above_table();
                            return true;
                        }
                        "col" => {
                            self.pop_above_table();
                            self.push_implied("colgroup");
                            return true;
                        }
                        "tr" => {
                            if top == "tr" {
                                let index = self.stack.len() - 1;
                                self.pop_through(index);
                            }
                            if self.top_html_name() == Some("table") {
                                self.push_implied("tbody");
                            }
                            return true;
                        }
                        "td" | "th" => {
                            if top == "table" {
                                self.push_implied("tbody");
                            }
                            if self.top_html_name() != Some("tr") {
                                self.push_implied("tr");
                            }
                            return true;
                        }
                        "table" => {
                            if let Some(table) = self.top_cache().table {
                                self.pop_through(table);
                            }
                            continue;
                        }
                        _ => {
                            self.imply_cell();
                            continue;
                        }
                    }
                }
                Some("colgroup") => {
                    if name == "col" {
                        return true;
                    }
                    let index = self.stack.len() - 1;
                    self.pop_through(index);
                    continue;
                }
                _ => {}
            }
            if is_table_part(name) {
                let cache = self.top_cache();
                match (cache.cell_or_caption, cache.table) {
                    (Some(cell), _) => self.pop_through(cell),
                    // Table structure clears back to its table, as in a browser.
                    (None, Some(table)) => self.pop_through(table + 1),
                    (None, None) => return false,
                }
                continue;
            }
            break;
        }
        if !reconstructs_before(name) && !is_table_part(name) && name != "table" {
            // Blocks (but not tables, which browsers nest) don't go inside a
            // formatting element: close it here and reopen it inside. That is
            // what the adoption agency builds when the formatting's end tag
            // arrives inside the block (`<b><p>x</b> y</p>` is
            // `<b></b><p><b>x</b> y</p>`), and the same rendering otherwise.
            while let Some(top) = self.stack.last() {
                if top.ns != Ns::Html || top.start_tag.is_none() {
                    break;
                }
                let index = self.stack.len() - 1;
                self.pop_through(index);
            }
        }
        if name == "li" {
            if let Some(li) = self.top_cache().li {
                self.pop_through(li);
            }
        } else if matches!(name, "dd" | "dt") {
            if let Some(item) = self.top_cache().dd_dt {
                self.pop_through(item);
            }
        }
        if closes_p(name) {
            if let Some(p) = self.top_cache().p {
                self.pop_through(p);
            }
        }
        if is_heading(name) && self.top_html_name().is_some_and(is_heading) {
            let index = self.stack.len() - 1;
            self.pop_through(index);
        }
        if name == "a" {
            if let Some(a) = self.top_cache().a {
                self.pop_through(a);
            }
            self.forget_formatting(&LocalName::from("a"));
        }
        if matches!(name, "rt" | "rp")
            && self
                .nearest(Ns::Html, &LocalName::from("ruby"), self.stack.len())
                .is_some()
        {
            // Generate implied end tags (all but `rtc` for `rt`).
            while matches!(
                self.top_html_name(),
                Some("li" | "dd" | "dt" | "p" | "rb" | "rp" | "rt" | "option" | "optgroup")
            ) {
                let index = self.stack.len() - 1;
                self.pop_through(index);
            }
        }
        true
    }

    /// Make room for text; false when it can't go anywhere.
    pub(crate) fn place_text(&mut self, text: &str) -> bool {
        loop {
            match self.top_html_name() {
                Some("table" | "tbody" | "thead" | "tfoot" | "tr") => {
                    if is_html_whitespace(text) {
                        return true;
                    }
                    self.imply_cell();
                }
                Some("colgroup") => {
                    if is_html_whitespace(text) {
                        return true;
                    }
                    let index = self.stack.len() - 1;
                    self.pop_through(index);
                }
                _ => return true,
            }
        }
    }

    /// The frame (below `limit`) an end tag `name` closes, or None when the
    /// tree builder would ignore it.
    pub(crate) fn end_tag_target(&self, name: &LocalName, limit: usize) -> Option<usize> {
        let top = self.stack.get(limit.checked_sub(1)?)?;
        let c = top.cache;
        if top.ns != Ns::Html {
            let foreign = [Ns::Svg, Ns::MathMl]
                .into_iter()
                .filter_map(|ns| self.nearest(ns, name, limit))
                .max();
            if let Some(i) = foreign {
                if c.html.is_none_or(|h| i > h) {
                    return Some(i);
                }
            }
        }
        let after = |bound: Option<usize>, i: usize| bound.is_none_or(|b| i > b);
        let n: &str = name;
        match n {
            "p" => c.p,
            _ if is_heading(n) => c.heading,
            "li" => self
                .nearest(Ns::Html, name, limit)
                .filter(|&i| after(c.list_scope_boundary, i)),
            "table" => self
                .nearest(Ns::Html, name, limit)
                .filter(|&i| Some(i) == c.table),
            _ if is_table_part(n) => self
                .nearest(Ns::Html, name, limit)
                .filter(|&i| after(c.table, i)),
            _ if is_special(Ns::Html, n) || is_formatting(n) => self
                .nearest(Ns::Html, name, limit)
                .filter(|&i| after(c.scope_boundary, i)),
            _ => self
                .nearest(Ns::Html, name, limit)
                .filter(|&i| after(c.special, i)),
        }
    }

    // ---- Active formatting elements ----

    /// Track a popped frame: a formatting element closed by anything but its
    /// own end tag stays "active" and is reopened later, as browsers do
    /// (`<p><i>a</p><p>b` keeps `b` italic); closing a cell or caption
    /// forgets everything opened inside it.
    pub(crate) fn note_popped(&mut self, frame: Frame, explicit: bool) {
        if frame.ns != Ns::Html {
            return;
        }
        if matches!(&*frame.name, "td" | "th" | "caption") {
            self.pending_formatting.pop();
            return;
        }
        if self.reconstruct_budget == 0 {
            return;
        }
        if let (Some(start_tag), false) = (frame.start_tag, explicit) {
            let depth = self.stack.len();
            let segment = self.current_segment();
            // The Noah's Ark rule: at most three identical entries. The scan
            // runs only when there are three, which takes identical tags.
            if segment.count(&frame.name) >= 3 {
                let identical = segment
                    .entries
                    .iter()
                    .filter(|e| e.name == frame.name && e.start_tag == start_tag)
                    .count();
                if identical >= 3 {
                    if let Some(i) = segment
                        .entries
                        .iter()
                        .position(|e| e.name == frame.name && e.start_tag == start_tag)
                    {
                        segment.remove(i);
                    }
                }
            }
            segment.push(PendingFormatting {
                depth,
                name: frame.name,
                start_tag,
            });
        }
    }

    /// The entries after the last cell or caption marker.
    fn current_segment(&mut self) -> &mut FormattingSegment {
        if self.pending_formatting.is_empty() {
            self.pending_formatting.push(FormattingSegment::default());
        }
        let last = self.pending_formatting.len() - 1;
        &mut self.pending_formatting[last]
    }

    pub(crate) fn note_marker(&mut self) {
        self.pending_formatting.push(FormattingSegment::default());
    }

    /// Drop the last entry for `name` after the last marker: its end tag
    /// arrived while no element of that name was open.
    pub(crate) fn forget_formatting(&mut self, name: &LocalName) {
        let segment = self.current_segment();
        if segment.count(name) == 0 {
            return;
        }
        if let Some(i) = segment.entries.iter().rposition(|e| e.name == *name) {
            segment.remove(i);
        }
    }

    pub(crate) fn reconstruct_formatting(&mut self) {
        if self
            .pending_formatting
            .last()
            .is_none_or(|segment| segment.entries.is_empty())
        {
            return;
        }
        // Not in foreign content, and not where only table structure goes
        // (whitespace there is kept without reconstructing).
        if self.stack.last().is_some_and(|f| f.ns != Ns::Html)
            || matches!(
                self.top_html_name(),
                Some("table" | "tbody" | "thead" | "tfoot" | "tr" | "colgroup")
            )
        {
            return;
        }
        let mut entries = std::mem::take(self.current_segment()).entries;
        // Outermost first, as they were open.
        entries.sort_by_key(|e| e.depth);
        for PendingFormatting {
            name, start_tag, ..
        } in entries
        {
            // Charged for the end tag it will also cost.
            let cost = 2 * start_tag.len();
            if cost > self.reconstruct_budget {
                // Out of budget for good: stop tracking (`note_popped`).
                self.reconstruct_budget = 0;
                continue;
            }
            if self.stack.len() >= MAX_DOM_DEPTH {
                continue;
            }
            self.reconstruct_budget -= cost;
            self.out.push_str(&start_tag);
            self.output_pre_fresh = false;
            self.push(name, Ns::Html, false);
            if let Some(frame) = self.stack.last_mut() {
                frame.start_tag = Some(start_tag);
            }
        }
    }
}
