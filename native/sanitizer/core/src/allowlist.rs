//! What entry content may contain, by namespace. The streaming pass
//! (`sanitize.rs`) applies these; every entry must be safe in *any* namespace
//! a browser could put it in, because the pass's idea of the namespace only
//! affects fidelity (see the module doc there).

use crate::urls::{is_image_url_allowed, is_url_allowed};

/// HTML elements kept (attributes per [`attr_allowed`]).
pub const HTML_TAGS: &[&str] = &[
    // Sections & blocks
    "p",
    "div",
    "span",
    "section",
    "article",
    "header",
    "footer",
    "main",
    "aside",
    "nav",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
    "pre",
    "hr",
    "br",
    "figure",
    "figcaption",
    "details",
    "summary",
    "address",
    // Inline text semantics
    "a",
    "b",
    "strong",
    "i",
    "em",
    "u",
    "s",
    "strike",
    "del",
    "ins",
    "mark",
    "small",
    "sub",
    "sup",
    "abbr",
    "cite",
    "q",
    "code",
    "kbd",
    "samp",
    "var",
    "time",
    "wbr",
    "bdi",
    "bdo",
    "ruby",
    "rt",
    "rp",
    "dfn",
    // Lists
    "ul",
    "ol",
    "li",
    "dl",
    "dt",
    "dd",
    // Tables
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "caption",
    "colgroup",
    "col",
    // Media
    "img",
    "picture",
    "source",
    "audio",
    "video",
    "track",
    // `input` is allowed ONLY as an inert GFM task-list checkbox (issue #1439):
    // `input_attrs` drops every attribute, keeps `checked`, and forces
    // `type="checkbox" disabled`, so it can carry no name/value/form binding and
    // no event handler. Any other input type is removed entirely.
    "input",
    // `iframe` is allowed ONLY for allow-listed media-embed providers (issue
    // #922): `iframe_attrs` validates the src against normalize_embed and
    // rewrites it to the provider's canonical host with a forced sandbox;
    // anything else is removed entirely.
    "iframe",
];

/// MathML elements kept.
pub const MATHML_TAGS: &[&str] = &[
    // Presentation MathML (MathML Core renders natively). Excluded from the
    // allow-list (and no `href`): `semantics` is unwrapped so its presentation
    // child renders; `annotation`/`annotation-xml` are dropped with content
    // (see DROP_WITH_CONTENT — raw-TeX-source leak + mXSS vector).
    "math",
    "mrow",
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "mspace",
    "msup",
    "msub",
    "msubsup",
    "mfrac",
    "msqrt",
    "mroot",
    "mover",
    "munder",
    "munderover",
    "mmultiscripts",
    "mprescripts",
    "mtable",
    "mtr",
    "mtd",
    "mlabeledtr",
    "mpadded",
    "mphantom",
    "menclose",
    "mstyle",
    "merror",
    "maction",
];

/// Elements dropped together with their content rather than unwrapped. Every
/// raw-text/RCDATA element is here (iframe aside, which survives only as an
/// empty embed): the pass never writes raw text, and an unwrapped `<title>`'s
/// content would be markup. `option`/`select` are form controls, and MathML
/// annotations hold raw TeX source (or, in `annotation-xml`, an HTML
/// integration point) that readers should never see.
pub(crate) const DROP_WITH_CONTENT: &[&str] = &[
    "script",
    "style",
    "textarea",
    "option",
    "title",
    "xmp",
    "noembed",
    "noframes",
    "noscript",
    "plaintext",
    "select",
    // MathML annotations. `<semantics>` is unwrapped (its presentation-MathML
    // child renders natively), but its annotations must be dropped WITH content,
    // not unwrapped: `<annotation encoding="application/x-tex">` holds the raw
    // LaTeX source (KaTeX/MathJax emit it), which unwrapping would spill into
    // the page as visible text next to every equation; `<annotation-xml>` is an
    // HTML integration point and a classic mXSS vector, so dropping it and its
    // subtree is strictly safer than unwrapping (keeping children). Neither is
    // used for visual rendering or screen-reader a11y — those use the
    // presentation MathML we keep.
    "annotation",
    "annotation-xml",
];

/// Global attributes allowed on any element (`data-*` and `aria-*` handled
/// separately). `role` and `aria-*` are ARIA hooks: inert (no script, no URL,
/// no resource load), and required for
/// assistive tech — e.g. LessWrong footnotes carry `role="doc-noteref"` /
/// `"doc-endnotes"` / `"doc-endnote"` that screen readers announce as
/// footnotes. Allowing them matches DOMPurify's default ARIA handling.
pub(crate) const GLOBAL_ATTRS: &[&str] = &["class", "id", "title", "dir", "lang", "role"];

/// MathML presentation attributes — allowed on every element, matching
/// sanitize.ts's `allowedAttributes["*"]` (no `href`, no event handlers).
pub(crate) const MATHML_ATTRS: &[&str] = &[
    "displaystyle",
    "scriptlevel",
    "mathvariant",
    "mathcolor",
    "mathbackground",
    "dir",
    "display",
    "linethickness",
    "fence",
    "separator",
    "stretchy",
    "symmetric",
    "largeop",
    "movablelimits",
    "accent",
    "accentunder",
    "lspace",
    "rspace",
    "width",
    "height",
    "depth",
    "voffset",
    "open",
    "close",
    "separators",
    "notation",
    "columnalign",
    "rowalign",
    "columnspan",
    "rowspan",
    "columnlines",
    "rowlines",
    "subscriptshift",
    "superscriptshift",
];

const SAFE_SCHEMES: &[&str] = &["http", "https", "mailto", "tel"];
// img/source src (and srcset candidates): http/https + data URIs (feeds embed
// base64 images). Deliberately NOT mailto/tel: they aren't image sources.
// `data:` is MIME-gated to `image/*` by `is_image_url_allowed` (a
// `data:text/html` image source would otherwise be a stored-HTML sink), which
// still permits `data:image/svg+xml` since an SVG rendered as an image is
// passive.
pub(crate) const IMAGE_SCHEMES: &[&str] = &["http", "https", "data"];

pub(crate) fn attr_allowed(tag: &str, name: &str) -> bool {
    if GLOBAL_ATTRS.contains(&name)
        || MATHML_ATTRS.contains(&name)
        || name.starts_with("data-")
        || name.starts_with("aria-")
    {
        return true;
    }
    match tag {
        // `target`/`rel` are never kept from the source: external links get
        // ours (see `html_attrs`) and nothing else opens a new context, so
        // no source value can hand a page `window.opener`.
        "a" => matches!(name, "href" | "name"),
        // `align` floats an image left or right, the one layout request feed
        // markup can make without a stylesheet; value-checked by
        // `canonical_align`.
        "img" => matches!(
            name,
            "src"
                | "srcset"
                | "sizes"
                | "alt"
                | "width"
                | "height"
                | "loading"
                | "decoding"
                | "align"
        ),
        "source" => matches!(name, "src" | "srcset" | "type" | "media" | "sizes"),
        "video" => matches!(
            name,
            "src" | "poster" | "width" | "height" | "controls" | "loop" | "muted" | "preload"
        ),
        "audio" => matches!(name, "src" | "controls" | "loop" | "muted" | "preload"),
        "track" => matches!(name, "src" | "kind" | "srclang" | "label" | "default"),
        // `align` is how Markdown/GFM tables carry column alignment
        // (`| :-: |`). Presentational only — no script or resource surface —
        // and value-checked by `canonical_align`.
        "th" => matches!(name, "colspan" | "rowspan" | "scope" | "headers" | "align"),
        "td" => matches!(name, "colspan" | "rowspan" | "headers" | "align"),
        "col" | "colgroup" => name == "span",
        "time" => name == "datetime",
        "math" => name == "xmlns",
        _ => false,
    }
}

/// `align` is the one keyword-valued attribute we allow, so its value is
/// constrained to the three alignments GFM emits on cells, and to `left` and
/// `right` (a float) on images — an allow-listed attribute should never carry
/// an arbitrary string. Returns the canonical spelling, or None to drop the
/// attribute.
///
/// Canonicalizing, not just checking, is what makes the attribute *do*
/// something: on cells `align` is a presentational hint that Typography's CSS
/// overrides, so it only takes effect through the reader CSS, which matches
/// the exact token (as do the image float rules). Accepting ` CENTER ` (or an
/// entity-obfuscated `&#99;enter`) and writing it back raw would leave a cell
/// that survived sanitization and still rendered unaligned.
pub(crate) fn canonical_align(tag: &str, value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "left" => Some("left"),
        "center" if tag != "img" => Some("center"),
        "right" => Some("right"),
        _ => None,
    }
}

/// Schemes allowed for a URL-carrying attribute on a given tag; None when
/// the attribute doesn't carry a URL (no scheme check).
pub(crate) fn url_schemes_for(tag: &str, name: &str) -> Option<&'static [&'static str]> {
    match (tag, name) {
        ("a", "href") => Some(SAFE_SCHEMES),
        ("img", "src") | ("source", "src") => Some(IMAGE_SCHEMES),
        ("video", "src") | ("audio", "src") | ("track", "src") | ("video", "poster") => {
            Some(SAFE_SCHEMES)
        }
        _ => None,
    }
}

/// SVG elements kept (issue #923): DOMPurify's `svg` + `svgFilters` minus its
/// `svgDisallowed` set, `style`, the animation elements, `foreignObject`
/// (arbitrary HTML) and `use`, and `font` (renders nowhere, and breaks out of
/// MathML). Any other SVG element is dropped with its subtree.
pub(crate) const ALLOWED_SVG_TAGS: &[&str] = &[
    "svg",
    "a",
    "altglyph",
    "altglyphdef",
    "altglyphitem",
    "circle",
    "clippath",
    "defs",
    "desc",
    "ellipse",
    "filter",
    "g",
    "glyph",
    "glyphref",
    "hkern",
    "image",
    "line",
    "lineargradient",
    "marker",
    "mask",
    "metadata",
    "path",
    "pattern",
    "polygon",
    "polyline",
    "radialgradient",
    "rect",
    "stop",
    "switch",
    "symbol",
    "text",
    "textpath",
    "title",
    "tref",
    "tspan",
    "view",
    "vkern",
    // Filter primitives (safe; static rendering only).
    "feblend",
    "fecolormatrix",
    "fecomponenttransfer",
    "fecomposite",
    "feconvolvematrix",
    "fediffuselighting",
    "fedisplacementmap",
    "fedistantlight",
    "fedropshadow",
    "feflood",
    "fefunca",
    "fefuncb",
    "fefuncg",
    "fefuncr",
    "fegaussianblur",
    "feimage",
    "femerge",
    "femergenode",
    "femorphology",
    "feoffset",
    "fepointlight",
    "fespecularlighting",
    "fespotlight",
    "fetile",
    "feturbulence",
];

/// DOMPurify's SVG attribute set minus `style`; no event handlers.
pub(crate) const ALLOWED_SVG_ATTRS: &[&str] = &[
    "accent-height",
    "accumulate",
    "additive",
    "alignment-baseline",
    "amplitude",
    "ascent",
    "attributename",
    "attributetype",
    "azimuth",
    "basefrequency",
    "baseline-shift",
    "begin",
    "bias",
    "by",
    "clip",
    "clippathunits",
    "clip-path",
    "clip-rule",
    "color",
    "color-interpolation",
    "color-interpolation-filters",
    "color-profile",
    "color-rendering",
    "cx",
    "cy",
    "d",
    "dx",
    "dy",
    "diffuseconstant",
    "direction",
    "display",
    "divisor",
    "dur",
    "edgemode",
    "elevation",
    "end",
    "exponent",
    "fill",
    "fill-opacity",
    "fill-rule",
    "filter",
    "filterunits",
    "flood-color",
    "flood-opacity",
    "font-family",
    "font-size",
    "font-size-adjust",
    "font-stretch",
    "font-style",
    "font-variant",
    "font-weight",
    "fx",
    "fy",
    "g1",
    "g2",
    "glyph-name",
    "glyphref",
    "gradientunits",
    "gradienttransform",
    "height",
    "href",
    "id",
    "image-rendering",
    "in",
    "in2",
    "intercept",
    "k",
    "k1",
    "k2",
    "k3",
    "k4",
    "kerning",
    "keypoints",
    "keysplines",
    "keytimes",
    "lang",
    "lengthadjust",
    "letter-spacing",
    "kernelmatrix",
    "kernelunitlength",
    "lighting-color",
    "local",
    "marker-end",
    "marker-mid",
    "marker-start",
    "markerheight",
    "markerunits",
    "markerwidth",
    "maskcontentunits",
    "maskunits",
    "max",
    "mask",
    "mask-type",
    "media",
    "method",
    "mode",
    "min",
    "name",
    "numoctaves",
    "offset",
    "operator",
    "opacity",
    "order",
    "orient",
    "orientation",
    "origin",
    "overflow",
    "paint-order",
    "path",
    "pathlength",
    "patterncontentunits",
    "patterntransform",
    "patternunits",
    "points",
    "preservealpha",
    "preserveaspectratio",
    "primitiveunits",
    "r",
    "rx",
    "ry",
    "radius",
    "refx",
    "refy",
    "repeatcount",
    "repeatdur",
    "restart",
    "result",
    "rotate",
    "scale",
    "seed",
    "shape-rendering",
    "slope",
    "specularconstant",
    "specularexponent",
    "spreadmethod",
    "startoffset",
    "stddeviation",
    "stitchtiles",
    "stop-color",
    "stop-opacity",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-opacity",
    "stroke",
    "stroke-width",
    "surfacescale",
    "systemlanguage",
    "tabindex",
    "tablevalues",
    "targetx",
    "targety",
    "transform",
    "transform-origin",
    "text-anchor",
    "text-decoration",
    "text-rendering",
    "textlength",
    "type",
    "u1",
    "u2",
    "unicode",
    "values",
    "viewbox",
    "visibility",
    "version",
    "vert-adv-y",
    "vert-origin-x",
    "vert-origin-y",
    "width",
    "word-spacing",
    "wrap",
    "writing-mode",
    "xchannelselector",
    "ychannelselector",
    "x",
    "x1",
    "x2",
    "xmlns",
    "y",
    "y1",
    "y2",
    "z",
    "zoomandpan",
    // Namespaced attributes preserved for well-formed SVG.
    "xlink:href",
    "xml:space",
    "xml:lang",
    "xmlns:xlink",
];

/// Whether an `href`/`xlink:href` value is allowed on the given SVG element.
/// Links get the HTML link schemes and images the image ones; every other
/// element only references something in the document (`#fragment`).
pub(crate) fn is_href_allowed(tag: &str, value: &str) -> bool {
    match tag {
        "a" => is_url_allowed(value, SAFE_SCHEMES),
        "image" | "feimage" => is_image_url_allowed(value, IMAGE_SCHEMES),
        _ => value.trim().starts_with('#'),
    }
}
