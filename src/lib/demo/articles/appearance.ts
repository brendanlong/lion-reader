import { type DemoArticle } from "./types";
import { LION_READER_REPO_URL } from "@/lib/github-issue";

const article: DemoArticle = {
  id: "appearance",
  subscriptionId: "reading-experience",
  type: "web",
  url: `${LION_READER_REPO_URL}/pull/304`,
  title: "Appearance & Themes",
  author: null,
  summary:
    "Pick your font, text size, and list layout, and choose a theme for daytime, late-night reading, or e-ink screens.",
  publishedAt: new Date("2026-12-16T18:00:00Z"),
  score: 80,
  starred: false,
  summaryHtml: `<p>Lion Reader offers <strong>Light</strong>, <strong>Dark</strong>, and <strong>e-paper</strong> themes, with an Auto option that follows your device&rsquo;s setting and switches to e-paper on e-ink readers. Choose a serif or sans-serif font, adjust text size and alignment, and switch between Comfortable and Compact list views; settings save per device.</p>`,
  summaryModelId: "claude-sonnet-5",
  summaryGeneratedAt: new Date("2026-10-03"),
  contentHtml: `
    <p>Pick the theme, font, and text size that suit your eyes. The real settings are at the bottom of this article, so you can try them now and watch this page change as you adjust them.</p>

    <h3>Themes for Any Light</h3>

    <ul>
      <li><strong>Light</strong> &mdash; clean and bright for daytime reading.</li>
      <li><strong>Dark</strong> &mdash; made for reading in bed. It uses warm amber highlights and neutral grays, with no blue, to cut down on blue light late at night.</li>
      <li><strong>E-paper</strong> &mdash; for Kindle, Kobo, Boox, and other e-ink screens, with high contrast that stays readable in grayscale.</li>
    </ul>

    <p>Leave it on <strong>Auto</strong> and Lion Reader follows your device&rsquo;s light or dark setting &mdash; and switches to e-paper on its own when you open it in an e-reader&rsquo;s web browser. Settings are saved on each device, so your phone can stay dark while your e-reader stays on e-paper.</p>

    <h3>Text the Way You Like It</h3>

    <p>Choose a serif font like Literata or Merriweather, a sans-serif like Inter, or your device&rsquo;s own. Make the text bigger or smaller, and pick left-aligned or justified paragraphs.</p>

    <h3>Roomy or Compact Lists</h3>

    <p>The default <strong>Comfortable</strong> list shows each article as a card with a short preview. Switch to <strong>Compact</strong> to fit many more articles on screen at once when you&rsquo;re working through a backlog.</p>

    <h3>Hide Unread Counts</h3>

    <p>If a growing number next to every feed feels like a to-do list, turn off <strong>Show unread counts</strong>. Your feeds and tags stay in the sidebar; only the numbers go away. See <a href="/demo/all?entry=unread-counts">Read Without Unread Counts</a> for more ways to make your reader feel less like a to-do list.</p>

    <h3>Footnotes Without the Jump</h3>

    <p>When an article has footnotes, rest your mouse on a footnote&rsquo;s number to read the note right where you are, without losing your place.<sup><a href="#appearance-fn1" id="appearance-fnref1" role="doc-noteref">1</a></sup> On a touch screen, tapping still jumps to the note.</p>

    <section class="footnotes" role="doc-endnotes">
      <ol>
        <li id="appearance-fn1"><p>Like this one. You can also press Tab to reach a footnote&rsquo;s number and show its note from the keyboard, and Esc to hide it. <a href="#appearance-fnref1" role="doc-backlink">&#x21A9;&#xFE0E;</a></p></li>
      </ol>
    </section>
  `,
};

export default article;
