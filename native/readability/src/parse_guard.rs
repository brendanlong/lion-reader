//! Bounds the cost of parsing a page before dom_smoothie parses it for real.
//!
//! html5ever's tree builder is superlinear on hostile markup in several ways,
//! all inside the parse dom_smoothie runs, so nothing after it can help:
//! scope checks and implied end tags walk the stack of open elements (deep
//! nesting, including nesting the adoption agency rebuilds under
//! `<b><i><div></b>`), and unclosed formatting elements are recreated for
//! every later block. Measured: 512 KB of unclosed `<div>`s took 42 s, and
//! 469 KB of `<b><i><div></b>` 20 s.
//!
//! So this runs the same tree builder into a sink that keeps only each
//! element's name and depth, counting every call the tree builder makes, and
//! feeds it a chunk at a time. It gives up at the first chunk where the tree is
//! deeper than [`MAX_DOM_DEPTH`] or the calls exceed [`OPS_PER_BYTE`] per byte
//! fed: scope walks are `elem_name` calls and recreated elements are
//! `create_element` calls, so the count is the tree builder's work. Either way
//! the cost of the check stays linear in the input.

use std::borrow::Cow;
use std::cell::{Cell, Ref, RefCell};
use std::rc::Rc;

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::{ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::{parse_document, Attribute, QualName};

/// Maximum DOM nesting depth handed to the extractor. dom_smoothie's scoring
/// passes are super-linear in nesting depth (measured: depth 2000 ≈ 7s,
/// 3000 ≈ 22s, 5000 doesn't finish in a minute), and so is the parse itself
/// (module doc), and extraction runs on attacker-controlled HTML, so
/// pathological nesting must fail fast to the raw-content fallback. Real
/// articles nest a few dozen levels; Blink flattens the tree beyond 512.
pub const MAX_DOM_DEPTH: usize = 512;

/// The check must run the tree builder dom_smoothie parses with: this fails
/// to compile if the two `html5ever`s ever resolve to different versions.
const _: fn(dom_smoothie::dom_query::LocalName) -> html5ever::LocalName = |name| name;

/// Tree-builder calls allowed per input byte, where a created element also
/// pays for its attributes. Real pages measured 0.03–0.4
/// (Wikipedia, the HTML spec, MDN, BBC, GitHub, LessWrong) and sloppy markup
/// such as unclosed `<p>`s, table soup and misnested formatting 2–3.5; the
/// hostile shapes above take hundreds to thousands.
const OPS_PER_BYTE: u64 = 32;

/// Calls allowed regardless of size. Every block start tag walks the stack of
/// open elements, so a short page nested near [`MAX_DOM_DEPTH`] costs about
/// `MAX_DOM_DEPTH²/2` calls; the floor covers that, so the depth limit and not
/// the budget decides such pages. (On a large page, tag density and depth
/// trade off: thousands of tiny blocks 200 deep exceed the per-byte budget.)
const OPS_FLOOR: u64 = (MAX_DOM_DEPTH * MAX_DOM_DEPTH) as u64;

/// Input fed to the tree builder between checks. A chunk is all the work
/// that can happen past either limit before the check notices: at most a
/// few hundred tags, each walking a stack no deeper than the input so far.
const CHUNK_BYTES: usize = 1024;

/// What the tree builder needs to know about a node: its name, if it's an
/// element, and how deep it sits.
struct Node {
    name: Option<QualName>,
    depth: usize,
}

struct DepthSink {
    nodes: RefCell<Vec<Node>>,
    /// Calls the tree builder has made: its work, as far as the sink can see.
    ops: Rc<Cell<u64>>,
    too_deep: Rc<Cell<bool>>,
}

impl DepthSink {
    fn tick(&self) {
        self.ops.set(self.ops.get() + 1);
    }

    fn add(&self, name: Option<QualName>) -> usize {
        let mut nodes = self.nodes.borrow_mut();
        nodes.push(Node { name, depth: 0 });
        nodes.len() - 1
    }

    fn depth(&self, node: usize) -> usize {
        self.nodes.borrow()[node].depth
    }

    fn place(&self, child: NodeOrText<usize>, depth: usize) {
        if let NodeOrText::AppendNode(node) = child {
            self.nodes.borrow_mut()[node].depth = depth;
            if depth > MAX_DOM_DEPTH {
                self.too_deep.set(true);
            }
        }
    }
}

impl TreeSink for DepthSink {
    type Handle = usize;
    type Output = ();
    type ElemName<'a> = Ref<'a, QualName>;

    fn finish(self) {}

    fn parse_error(&self, _msg: Cow<'static, str>) {}

    fn get_document(&self) -> usize {
        0
    }

    fn elem_name<'a>(&'a self, target: &'a usize) -> Ref<'a, QualName> {
        self.tick();
        Ref::map(self.nodes.borrow(), |nodes| {
            nodes[*target].name.as_ref().expect("not an element")
        })
    }

    fn create_element(&self, name: QualName, attrs: Vec<Attribute>, flags: ElementFlags) -> usize {
        // A recreated formatting element copies its attributes, so charge for
        // them: otherwise a few attribute-heavy ones, recreated for every
        // block, multiply the document's size within the call budget.
        let attr_bytes: usize = attrs.iter().map(|a| a.value.len()).sum();
        self.ops
            .set(self.ops.get() + 1 + attrs.len() as u64 + (attr_bytes / 8) as u64);
        let id = self.add(Some(name));
        if flags.template {
            // The template's contents fragment, which `get_template_contents`
            // finds right after it.
            self.add(None);
        }
        id
    }

    fn create_comment(&self, _text: StrTendril) -> usize {
        self.add(None)
    }

    fn create_pi(&self, _target: StrTendril, _data: StrTendril) -> usize {
        self.add(None)
    }

    fn append(&self, parent: &usize, child: NodeOrText<usize>) {
        self.tick();
        self.place(child, self.depth(*parent) + 1);
    }

    fn append_based_on_parent_node(
        &self,
        element: &usize,
        prev_element: &usize,
        child: NodeOrText<usize>,
    ) {
        // Foster parenting: before the table, or inside the element before it.
        // Either way no deeper than this.
        let depth = self.depth(*element).max(self.depth(*prev_element) + 1);
        self.place(child, depth);
    }

    fn append_doctype_to_document(&self, _: StrTendril, _: StrTendril, _: StrTendril) {}

    fn get_template_contents(&self, target: &usize) -> usize {
        let contents = target + 1;
        let depth = self.depth(*target);
        self.nodes.borrow_mut()[contents].depth = depth;
        contents
    }

    fn same_node(&self, x: &usize, y: &usize) -> bool {
        self.tick();
        x == y
    }

    fn set_quirks_mode(&self, _mode: QuirksMode) {}

    fn append_before_sibling(&self, sibling: &usize, child: NodeOrText<usize>) {
        self.tick();
        self.place(child, self.depth(*sibling));
    }

    fn add_attrs_if_missing(&self, _target: &usize, _attrs: Vec<Attribute>) {}

    fn remove_from_parent(&self, _target: &usize) {
        self.tick();
    }

    // Moved children keep the depth they were appended at, which can
    // understate how deep they end up (as can appending to an element not yet
    // in the tree, which the adoption agency does). The call count still sees
    // the work such a tree costs, and the check on the finished tree in
    // `lib.rs` sees its real depth.
    fn reparent_children(&self, _node: &usize, _new_parent: &usize) {
        self.tick();
    }
}

/// Whether building the tree for `html` would nest deeper than
/// [`MAX_DOM_DEPTH`] or cost more than [`OPS_PER_BYTE`] tree-builder calls per
/// input byte. Takes time linear in `html` either way: it gives up within one
/// chunk of crossing either line.
pub fn parse_is_pathological(html: &str) -> bool {
    tree_builder_cost(html, Some(OPS_PER_BYTE)).is_none()
}

/// The number of tree-builder calls `html` takes, or None once it goes past
/// [`MAX_DOM_DEPTH`] or `ops_per_byte` (checked a chunk at a time).
fn tree_builder_cost(html: &str, ops_per_byte: Option<u64>) -> Option<u64> {
    let ops = Rc::new(Cell::new(0));
    let too_deep = Rc::new(Cell::new(false));
    let sink = DepthSink {
        nodes: RefCell::new(vec![Node {
            name: None,
            depth: 0,
        }]),
        ops: Rc::clone(&ops),
        too_deep: Rc::clone(&too_deep),
    };
    let mut parser = parse_document(sink, Default::default());
    let mut fed = 0u64;
    let mut rest = html;
    while !rest.is_empty() {
        let mut end = rest.len().min(CHUNK_BYTES);
        while !rest.is_char_boundary(end) {
            end += 1;
        }
        let (chunk, tail) = rest.split_at(end);
        parser.process(StrTendril::from_slice(chunk));
        fed += chunk.len() as u64;
        let over_budget =
            ops_per_byte.is_some_and(|per_byte| ops.get() > OPS_FLOOR + per_byte * fed);
        if too_deep.get() || over_budget {
            return None;
        }
        rest = tail;
    }
    parser.finish();
    (!too_deep.get()).then(|| ops.get())
}
