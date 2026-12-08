/**
 * SPIKE helpers for the streaming-sanitizer properties: parse output the way a
 * browser would in contexts other than a `<div>`, and the "re-serializes to
 * itself" check.
 */

import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

function contextElement(markup: string, path: number[]): Element {
  let node: ParentNode = parseFragment(markup);
  for (const i of path) node = node.childNodes[i] as Element;
  return node as Element;
}

/**
 * Context elements whose `innerHTML` puts the output in each namespace and
 * insertion mode a mis-nesting could leave it in.
 */
export const CONTEXTS: Record<string, () => Element> = {
  div: () => contextElement("<div></div>", [0]),
  svg: () => contextElement("<svg></svg>", [0]),
  math: () => contextElement("<math></math>", [0]),
  "svg title": () => contextElement("<svg><title></title></svg>", [0, 0]),
  "math mi": () => contextElement("<math><mi></mi></math>", [0, 0]),
  table: () => contextElement("<table></table>", [0]),
  p: () => contextElement("<p></p>", [0]),
};

export function parseIn(context: string, html: string): ParentNode {
  return parseFragment(CONTEXTS[context](), html, {});
}

export function* elementsOf(root: ParentNode): Generator<Element> {
  const stack: Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node) {
      yield node;
      stack.push(...node.childNodes);
    }
  }
}

/**
 * Whether a browser's tree for `html` (in a `<div>`) serializes back to `html`.
 * Parsing drops one newline straight after `<pre>` and the serializer no longer
 * writes it back, so that newline is expected to go. (Output escapes every `>`
 * in attribute values, so the regex finds exactly the `<pre>` start tags.)
 */
export function reserializesToItself(html: string): boolean {
  return serialize(parseIn("div", html)) === html.replace(/(<pre(?: [^>]*)?>)\n/g, "$1");
}
