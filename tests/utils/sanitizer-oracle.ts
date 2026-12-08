/**
 * Oracles for sanitizer property tests: each takes sanitizer *output* and says
 * what a browser would make of it, independently of the sanitizer's own
 * allow-lists (those are checked against html5ever in the native crate). The
 * checks here are the promises that hold whatever the allow-lists say: nothing
 * that runs script, loads an active document, or hands a page `window.opener`.
 */

import createDOMPurify from "dompurify";
import { parse, parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";

import { embedCanonicalHostnames } from "@lion-reader/sanitizer";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";

/** How entries are rendered: `innerHTML` of a `<div>` (scripting on). */
function parseAsInnerHtml(html: string): ParentNode {
  const div = parseFragment("<div></div>").childNodes[0] as Element;
  return parseFragment(div, html, {});
}

/** How a feed-reader API client renders it: inside its own full document. */
function parseInDocument(html: string): ParentNode {
  return parse(`<!DOCTYPE html><html><head></head><body>${html}</body></html>`);
}

function* elements(root: ParentNode): Generator<Element> {
  const stack: Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node) {
      yield node;
      if (node.tagName === "template") {
        stack.push(...(node as DefaultTreeAdapterMap["template"]).content.childNodes);
      }
      stack.push(...node.childNodes);
    }
  }
}

/** Elements that run script, load an active document, or change the page. */
const ACTIVE_ELEMENTS = new Set([
  "script",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "link",
  "form",
  "frame",
  "frameset",
  "style",
  "portal",
  "foreignobject",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "use",
  "handler",
  "listener",
]);

const URL_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
  "poster",
  "background",
  "data",
  "codebase",
  "cite",
  "longdesc",
  "ping",
  "lowsrc",
  "dynsrc",
  "manifest",
  "icon",
  "usemap",
]);

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/** The scheme a browser resolves `value` to (it strips the same whitespace). */
function protocolOf(value: string): string | null {
  try {
    return new URL(value, "https://reader.invalid/base/").protocol;
  } catch {
    return null;
  }
}

function isDataImage(value: string): boolean {
  return /^data:image\//i.test(value.replace(/[\t\n\r]/g, "").replace(/^[\0- ]+/, ""));
}

function badUrl(tag: string, attr: string, value: string): boolean {
  const protocol = protocolOf(value);
  if (protocol === null || SAFE_PROTOCOLS.has(protocol)) return false;
  const imageSink =
    (attr === "src" && (tag === "img" || tag === "source")) ||
    (tag === "image" && (attr === "href" || attr === "xlink:href")) ||
    (tag === "feimage" && (attr === "href" || attr === "xlink:href"));
  return !(protocol === "data:" && imageSink && isDataImage(value));
}

/** Candidate URLs of a `srcset`, split the way the HTML spec does. */
function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  let i = 0;
  const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  while (i < value.length) {
    while (i < value.length && (isWs(value[i]) || value[i] === ",")) i++;
    const start = i;
    while (i < value.length && !isWs(value[i])) i++;
    let url = value.slice(start, i);
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      let paren = false;
      while (i < value.length) {
        const c = value[i];
        if (c === "(") paren = true;
        else if (c === ")") paren = false;
        else if (c === "," && !paren) break;
        i++;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

const embedHosts = new Set(embedCanonicalHostnames());

function elementProblems(el: Element): string[] {
  const problems: string[] = [];
  const tag = el.tagName.toLowerCase();
  const attrs = new Map(el.attrs.map((a) => [(a.prefix ? `${a.prefix}:` : "") + a.name, a.value]));
  const describe = (what: string) => `<${el.namespaceURI === SVG_NS ? "svg:" : ""}${tag}> ${what}`;

  if (ACTIVE_ELEMENTS.has(tag)) problems.push(describe("active element"));
  if (tag === "iframe") {
    const src = attrs.get("src");
    let host: string | null = null;
    try {
      host = src ? new URL(src).hostname : null;
    } catch {
      host = null;
    }
    if (!attrs.has("sandbox")) problems.push(describe("iframe without sandbox"));
    // Which also covers the scripts + same-origin sandbox the embeds get: only
    // the providers' own origins may have it.
    if (!host || !embedHosts.has(host)) problems.push(describe(`iframe to ${src}`));
  }
  for (const [name, value] of attrs) {
    const lower = name.toLowerCase();
    if (lower.startsWith("on")) problems.push(describe(`event handler ${name}`));
    if (lower === "srcdoc") problems.push(describe("srcdoc"));
    if (lower === "style") problems.push(describe("style attribute"));
    if (lower === "is") problems.push(describe("customized built-in"));
    if (URL_ATTRS.has(lower) && badUrl(tag, lower, value)) {
      problems.push(describe(`${name}=${JSON.stringify(value)}`));
    }
    if (lower === "srcset" || lower === "imagesrcset") {
      for (const url of srcsetUrls(value)) {
        if (badUrl(tag, "src", url)) problems.push(describe(`srcset url ${JSON.stringify(url)}`));
      }
    }
    if (lower === "target") {
      const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
      if (!rel.includes("noopener") && !rel.includes("noreferrer")) {
        problems.push(describe(`target=${JSON.stringify(value)} without noopener`));
      }
    }
    if (lower === "http-equiv") problems.push(describe("http-equiv"));
  }
  // The sanitizer promises every external link opens in a new tab without
  // `window.opener` (sanitize.rs module doc).
  if (tag === "a" && el.namespaceURI === HTML_NS) {
    const href = attrs.get("href");
    const protocol = href === undefined ? null : protocolOf(href);
    const external =
      (protocol === "http:" || protocol === "https:") &&
      new URL(href!, "https://reader.invalid/base/").hostname !== "reader.invalid";
    if (
      external &&
      (attrs.get("target") !== "_blank" || attrs.get("rel") !== "noopener noreferrer")
    ) {
      problems.push(describe(`external link ${JSON.stringify(href)} without forced target/rel`));
    }
  }
  return problems;
}

/** Everything in `html` a browser would treat as script, an active document, or an opener leak. */
const RAW_TEXT_ELEMENTS = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
  "textarea",
  "title",
]);

/**
 * Output is concatenated by feed-reader API clients, so markup appended to it
 * must not turn into part of an attribute or a tag, or the raw text of an
 * element. Swallowed into a comment or into inert text is fine: that can only
 * hide markup, never create it. Returns where a probe element appended to
 * `html` ended up, if somewhere that matters.
 */
export function appendedMarkupGoesWrong(html: string): string | null {
  const withProbe = `${html}<form data-probe>`;
  for (const root of [parseAsInnerHtml(withProbe), parseInDocument(withProbe)]) {
    const els = [...elements(root)];
    if (els.some((el) => el.attrs.some((a) => a.name === "data-probe"))) continue;
    for (const el of els) {
      if (el.attrs.some((a) => a.name.includes("data-probe") || a.value.includes("data-probe"))) {
        return `inside an attribute of <${el.tagName}>`;
      }
      const inRawText = RAW_TEXT_ELEMENTS.has(el.tagName) && el.namespaceURI === HTML_NS;
      const text = el.childNodes.map((n) => ("value" in n ? n.value : "")).join("");
      if (inRawText && text.includes("data-probe")) return `inside the raw text of <${el.tagName}>`;
    }
  }
  return null;
}

/** The text a reader sees, whitespace-collapsed: every text node, in order. */
function visibleText(root: ParentNode): string {
  const parts: string[] = [];
  const stack: Node[] = [...root.childNodes].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("value" in node && node.nodeName === "#text") parts.push(node.value);
    if ("childNodes" in node) stack.push(...[...node.childNodes].reverse());
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

/**
 * How `before` and `after` would look different to a reader: different text,
 * or different elements, namespaces or attributes. Textual differences that
 * render the same (escaping, a dropped comment) are not differences.
 */
export function renderedDifference(before: string, after: string): string | null {
  const [a, b] = [parseAsInnerHtml(before), parseAsInnerHtml(after)];
  const [ta, tb] = [visibleText(a), visibleText(b)];
  if (ta !== tb) return `text ${JSON.stringify(ta)} became ${JSON.stringify(tb)}`;
  const [ea, eb] = [elementShape(a), elementShape(b)];
  if (ea.length !== eb.length || ea.some((x, i) => x !== eb[i])) {
    return `elements ${JSON.stringify(ea)} became ${JSON.stringify(eb)}`;
  }
  return null;
}

export function executionVectors(html: string): string[] {
  const problems: string[] = [];
  for (const root of [parseAsInnerHtml(html), parseInDocument(html)]) {
    for (const el of elements(root)) problems.push(...elementProblems(el));
  }
  return [...new Set(problems)];
}

function elementShape(root: ParentNode): string[] {
  return [...elements(root)]
    .map(
      (el) =>
        `${el.namespaceURI} ${el.tagName} ${el.attrs.map((a) => `${a.prefix ?? ""}:${a.name}=${a.value}`).join(" ")}`
    )
    .sort();
}

/**
 * mXSS: the elements a browser builds from `html` must survive its own
 * serialize → parse round trip (which `innerHTML` reads, and editors and our
 * narration do) with the same namespaces and attributes. Order may change —
 * markup like `<li><table><li>` foster-parents differently the second time,
 * which is harmless — and so may text (a newline after `<pre>` is eaten).
 * Returns the two serializations when they differ.
 */
export function roundTripDrift(html: string): { first: string; second: string } | null {
  const tree = parseAsInnerHtml(html);
  const first = serialize(tree);
  const reparsed = parseAsInnerHtml(first);
  const [a, b] = [elementShape(tree), elementShape(reparsed)];
  if (a.length === b.length && a.every((x, i) => x === b[i])) return null;
  return { first, second: serialize(reparsed) };
}

/** Needs a DOM: call from a test running under `@vitest-environment jsdom`. */
let purify: ReturnType<typeof createDOMPurify> | null = null;

/**
 * DOMPurify drops attribute values that look like markup closers even where
 * they are inert text (its `SAFE_FOR_XML` rule); those aren't a disagreement
 * about safety.
 */
const DOMPURIFY_XML_RULE = /((--!?|])>)|<\/(style|title|textarea)/i;

/**
 * Differential against DOMPurify: the URL-bearing and script-bearing
 * attributes DOMPurify strips from sanitizer *output*, i.e. ones it judges
 * unsafe that we kept. Its element removals are namespace hygiene (a MathML
 * `<mi>` outside `<math>`) that `executionVectors` and `roundTripDrift` judge
 * on their merits instead.
 */
export function domPurifyRemovals(html: string): string[] {
  purify ??= createDOMPurify(window);
  purify.sanitize(html, {
    ADD_TAGS: ["iframe"],
    ADD_ATTR: ["target", "allow", "allowfullscreen", "sandbox", "loading"],
  });
  const removals: string[] = [];
  for (const r of purify.removed) {
    if (!("attribute" in r) || !r.attribute) continue;
    const name = r.attribute.name.toLowerCase();
    const value = r.attribute.value;
    const risky =
      URL_ATTRS.has(name) || name === "srcset" || name.startsWith("on") || name === "style";
    // Newer DOMPurify releases also drop values containing other closers
    // (`</noscript`, `</iframe`); those are inert text in an attribute value,
    // and `executionVectors` judges the URL itself.
    if (!risky || DOMPURIFY_XML_RULE.test(value) || value.includes("</")) continue;
    const from = (r.from as unknown as { nodeName: string }).nodeName.toLowerCase();
    // DOMPurify judges a srcset as one URL; browsers split it into candidates
    // (and so does the sanitizer, #2335), so judge the candidates instead.
    if (name === "srcset" && srcsetUrls(value).every((url) => !badUrl(from, "src", url))) continue;
    // Passive `data:image/*` in an image sink is policy (sanitize.rs module doc).
    if (URL_ATTRS.has(name) && !badUrl(from, name, value) && isDataImage(value)) continue;
    removals.push(`${from}[${r.attribute.name}=${JSON.stringify(value)}]`);
  }
  return removals;
}
