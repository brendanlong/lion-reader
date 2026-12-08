//! Bounds the cost of parsing a deeply nested page, before dom_smoothie parses
//! it for real.
//!
//! html5ever's tree builder checks "has an element in scope" and closes
//! implied end tags by walking the stack of open elements, so each tag costs
//! time proportional to the nesting depth and a deep page costs quadratic
//! time to *parse*: 512 KB of unclosed `<div>`s took 42 s, all before the
//! depth guard in `lib.rs` could look at the finished tree. Browsers avoid
//! this by flattening the tree past 512 levels (Blink); html5ever has no such
//! limit and dom_smoothie owns its parse.
//!
//! So this runs the same tree builder into a sink that records only each
//! element's depth, fed a chunk at a time, and stops at the first chunk that
//! takes the tree past [`MAX_DOM_DEPTH`]. The stack never gets much deeper
//! than that plus one chunk's worth of tags, so the whole check is linear.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::{ElemName, ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::{parse_document, Attribute, LocalName, Namespace, QualName};

/// Maximum DOM nesting depth handed to the extractor. dom_smoothie's scoring
/// passes are super-linear in nesting depth (measured: depth 2000 ≈ 7s,
/// 3000 ≈ 22s, 5000 doesn't finish in a minute), and so is the parse itself
/// (module doc), and extraction runs on attacker-controlled HTML, so
/// pathological nesting must fail fast to the raw-content fallback. Real
/// articles nest a few dozen levels; Blink flattens the tree beyond 512.
pub const MAX_DOM_DEPTH: usize = 512;

/// Input fed to the tree builder between depth checks. Small enough that one
/// chunk of nothing but start tags can't deepen the stack by more than a few
/// thousand levels past the limit.
const CHUNK_BYTES: usize = 8 * 1024;

/// What the tree builder needs to know about a node: its name, if it's an
/// element, and how deep it sits.
struct Node {
    name: Option<QualName>,
    depth: usize,
}

/// An element's name, handed to the tree builder by value: the nodes live in
/// a `RefCell` that a borrowed name would keep locked across later calls.
#[derive(Debug)]
struct Name(QualName);

impl ElemName for Name {
    fn ns(&self) -> &Namespace {
        &self.0.ns
    }

    fn local_name(&self) -> &LocalName {
        &self.0.local
    }
}

struct DepthSink {
    nodes: RefCell<Vec<Node>>,
    too_deep: Rc<Cell<bool>>,
}

impl DepthSink {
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
    type ElemName<'a> = Name;

    fn finish(self) {}

    fn parse_error(&self, _msg: Cow<'static, str>) {}

    fn get_document(&self) -> usize {
        0
    }

    fn elem_name(&self, target: &usize) -> Name {
        let nodes = self.nodes.borrow();
        Name(nodes[*target].name.clone().expect("not an element"))
    }

    fn create_element(&self, name: QualName, _: Vec<Attribute>, flags: ElementFlags) -> usize {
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
        x == y
    }

    fn set_quirks_mode(&self, _mode: QuirksMode) {}

    fn append_before_sibling(&self, sibling: &usize, child: NodeOrText<usize>) {
        self.place(child, self.depth(*sibling));
    }

    fn add_attrs_if_missing(&self, _target: &usize, _attrs: Vec<Attribute>) {}

    fn remove_from_parent(&self, _target: &usize) {}

    // Moved children keep the depth they were appended at, which can only
    // understate how deep they end up; the check on the finished tree in
    // `lib.rs` sees the real depth.
    fn reparent_children(&self, _node: &usize, _new_parent: &usize) {}
}

/// Whether the tree a browser-conformant parser builds from `html` nests
/// deeper than [`MAX_DOM_DEPTH`], found in time linear in `html`.
pub fn parse_exceeds_max_depth(html: &str) -> bool {
    let too_deep = Rc::new(Cell::new(false));
    let sink = DepthSink {
        nodes: RefCell::new(vec![Node {
            name: None,
            depth: 0,
        }]),
        too_deep: Rc::clone(&too_deep),
    };
    let mut parser = parse_document(sink, Default::default());
    let mut rest = html;
    while !rest.is_empty() {
        let mut end = rest.len().min(CHUNK_BYTES);
        while !rest.is_char_boundary(end) {
            end += 1;
        }
        let (chunk, tail) = rest.split_at(end);
        parser.process(StrTendril::from_slice(chunk));
        if too_deep.get() {
            return true;
        }
        rest = tail;
    }
    parser.finish();
    too_deep.get()
}
