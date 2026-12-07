import { parseBodyAsBrowser } from "../../src/lib/narration/parse-html";
import { narrationRuns, type NarrationRun } from "../../src/lib/narration/runs";

/** The narration walk's paragraphs for `html`, over the tree a browser builds. */
export function narrationOf(html: string): NarrationRun[] {
  return narrationRuns(parseBodyAsBrowser(html));
}
