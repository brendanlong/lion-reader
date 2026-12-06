import { type DemoArticle } from "./types";

const article: DemoArticle = {
  id: "open-source",
  subscriptionId: "lion-reader",
  type: "web",
  url: "https://github.com/brendanlong/lion-reader",
  title: "Open Source & Self-Hostable",
  author: null,
  summary:
    "Lion Reader is free and open source. Read the code, run your own copy, or help build it on GitHub.",
  publishedAt: new Date("2026-12-05T00:51:59Z"),
  score: 190,
  starred: false,
  summaryHtml: `<p>Lion Reader is MIT-licensed open source, available hosted at lionreader.com (free, with a paid plan for higher limits) or self-hosted with no plan limits. Subscriptions export as OPML, and saved content exports as a zip. Self-hosting needs Docker, PostgreSQL and Redis. Contributions are welcome on GitHub.</p>`,
  summaryModelId: "claude-sonnet-5",
  summaryGeneratedAt: new Date("2026-12-06"),
  contentHtml: `
    <p>Lion Reader is <a href="https://github.com/brendanlong/lion-reader" target="_blank" rel="noopener noreferrer">open source</a> under the MIT license. Use the hosted version at lionreader.com (free, with a <a href="/pricing">paid plan</a> if you want higher limits), or run your own copy and keep every feed, article, and setting on hardware you control. Because the code is open, your reader never depends on one company deciding to keep it running.</p>

    <h3>Take Your Library Anywhere</h3>

    <p>Your subscriptions export to a <a href="/demo/all?entry=opml">standard OPML file</a> any feed reader can import. Saved articles, uploads, newsletters, and starred entries export too, as a zip with a readable page for each article and a bookmarks file browsers and bookmark managers can import. Lion Reader also works with <a href="/demo/all?entry=google-reader-api">existing RSS apps</a>, so you can switch apps without switching services.</p>

    <h3>Run Your Own</h3>

    <p>It&rsquo;s inexpensive to run for yourself or a small group, and your own copy has no plan limits. Features that depend on outside services &mdash; like signing in with Google, AI summaries, or receiving newsletters &mdash; are optional.</p>

    <details>
      <summary>What self-hosting needs</summary>
      <p>Lion Reader comes with a Dockerfile and needs a PostgreSQL database and a Redis cache alongside it. The <a href="https://github.com/brendanlong/lion-reader/blob/master/docs/DEPLOYMENT.md" target="_blank" rel="noopener noreferrer">deployment guide</a> walks through a full setup on Fly.io.</p>
    </details>

    <p>Bug reports, feature ideas, and pull requests are welcome on <a href="https://github.com/brendanlong/lion-reader/issues" target="_blank" rel="noopener noreferrer">GitHub</a>.</p>
  `,
};

export default article;
