/**
 * SPIKE: compares what a browser builds from the current pass's and the streaming
 * pass's output for real feed bodies.
 *   pnpm exec tsx scripts/spike-sanitizer-fidelity.mts feed1.xml feed2.xml …
 * Reports bodies with an identical tree and characters whose set of ancestor
 * elements differs (whitespace ignored), with the first difference of each.
 */
import { readFileSync } from "node:fs";
import { XMLParser } from "fast-xml-parser";
import { sanitizeEntryHtml, sanitizeEntryHtmlStreaming } from "@lion-reader/sanitizer";
import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";

type El = DefaultTreeAdapterMap["element"];
const div = () => parseFragment("<div></div>").childNodes[0] as El;
const parse = (h: string) => parseFragment(div(), h, {});
function text(n: DefaultTreeAdapterMap["node"]): string {
  if ("value" in n && n.nodeName === "#text") return (n as { value: string }).value;
  return "childNodes" in n
    ? (n.childNodes as DefaultTreeAdapterMap["node"][]).map(text).join("")
    : "";
}
function runs(n: DefaultTreeAdapterMap["node"], anc: string[], out: [string, string][]) {
  if (n.nodeName === "#text") {
    out.push([(n as { value: string }).value, [...new Set(anc)].sort().join(",")]);
    return out;
  }
  if ("childNodes" in n)
    for (const c of n.childNodes as DefaultTreeAdapterMap["node"][])
      runs(c, "tagName" in c ? [...anc, (c as El).tagName] : anc, out);
  return out;
}
function styledDiff(
  a: DefaultTreeAdapterMap["parentNode"],
  b: DefaultTreeAdapterMap["parentNode"]
): [number, string] {
  const perChar = (r: [string, string][]) =>
    r.flatMap(([t, k]) => [...t.replace(/\s+/g, "")].map(() => k));
  const [x, y] = [perChar(runs(a, [], [])), perChar(runs(b, [], []))];
  let n = 0;
  let ex = "";
  for (let i = 0; i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i]) {
      n++;
      if (!ex) ex = `${x[i]} -> ${y[i]}`;
    }
  return [n, ex];
}
const xml = new XMLParser({ ignoreAttributes: false, processEntities: true, htmlEntities: true });
const bodies: string[] = [];
for (const file of process.argv.slice(2)) {
  let doc;
  try {
    doc = xml.parse(readFileSync(file, "utf8"));
  } catch {
    continue;
  }
  const items = doc?.rss?.channel?.item ?? doc?.feed?.entry ?? [];
  for (const it of Array.isArray(items) ? items : [items]) {
    for (const v of [it["content:encoded"], it.content, it.description, it.summary]) {
      const s = typeof v === "string" ? v : v?.["#text"];
      if (typeof s === "string" && s.includes("<")) {
        bodies.push(s);
        break;
      }
    }
  }
}
let diffChars = 0,
  textChars = 0;
const styleEx: string[] = [];
let same = 0,
  sameText = 0,
  total = 0,
  bytes = 0,
  tCur = 0,
  tStr = 0;
for (const b of bodies) {
  total++;
  bytes += b.length;
  let t = performance.now();
  const cur = sanitizeEntryHtml(b).html;
  tCur += performance.now() - t;
  t = performance.now();
  const str = sanitizeEntryHtmlStreaming(b).html;
  tStr += performance.now() - t;
  const [a, c] = [parse(cur), parse(str)];
  if (serialize(a) === serialize(c)) same++;
  if (text(a) === text(c)) sameText++;
  const [nd, ex] = styledDiff(a, c);
  diffChars += nd;
  textChars += text(a).replace(/\s+/g, "").length;
  if (nd && styleEx.length < 12) {
    styleEx.push(`${nd} chars: ${ex}`);
    styleEx.push("   " + firstDiff(serialize(a), serialize(c)));
  }
}
function firstDiff(x: string, y: string) {
  let i = 0;
  while (x[i] === y[i]) i++;
  return `cur: …${JSON.stringify(x.slice(Math.max(0, i - 60), i + 80))}\n     str: …${JSON.stringify(y.slice(Math.max(0, i - 60), i + 80))}`;
}
console.log(
  `${total} bodies, ${(bytes / 1e6).toFixed(1)} MB; identical browser tree: ${same}; identical text: ${sameText}`
);
console.log(`time current ${tCur.toFixed(0)} ms, streaming ${tStr.toFixed(0)} ms`);
console.log(`chars whose ancestor-tag set differs: ${diffChars} of ${textChars}`);
console.log(styleEx.join("\n"));
