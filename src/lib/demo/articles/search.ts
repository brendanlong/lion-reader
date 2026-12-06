import { type DemoArticle } from "./types";

const article: DemoArticle = {
  id: "search",
  subscriptionId: "organization",
  type: "web",
  url: null,
  title: "Full-Text Search",
  author: null,
  summary:
    "Find any article you've ever had by a word from its title or text, closest matches first, within whatever list you're looking at.",
  publishedAt: new Date("2026-10-04T06:05:24Z"),
  score: 120,
  starred: false,
  summaryHtml: `<p>Searching matches both the title and full text across everything in your reader &mdash; the sites you follow, your newsletters, and your saved articles &mdash; and understands word variations like &ldquo;cook&rdquo; and &ldquo;cooking,&rdquo; including articles you&rsquo;ve already read. You can narrow a search to a single subscription, tag, or your saved items.</p>`,
  summaryModelId: "claude-sonnet-5",
  summaryGeneratedAt: new Date("2026-10-03"),
  contentHtml: `
    <p>Press <strong>/</strong> or tap the search icon and start typing. Lion Reader searches everything in your reader &mdash; the sites you follow, your <a href="/demo/all?entry=email-newsletters">newsletters</a>, and your <a href="/demo/all?entry=save-for-later">saved articles</a> &mdash; matching both the <strong>title</strong> and the <strong>full text</strong>, so you can track something down whether you remember the headline or just a phrase from the middle of the piece. The closest matches come back first.</p>

    <p>Search understands word variations, so you don&rsquo;t have to guess the exact wording: a search for <em>&ldquo;cook&rdquo;</em> also turns up <em>&ldquo;cooking&rdquo;</em> and <em>&ldquo;cooked.&rdquo;</em> And because it includes articles you&rsquo;ve already read, it&rsquo;s just as good for digging up something from months ago as for finding today&rsquo;s unread items.</p>

    <h3>Search Within a Newsletter, Tag, or Your Saved Articles</h3>

    <p>Search narrows the view you&rsquo;re in instead of replacing it. Searching from inside a single subscription, a <a href="/demo/all?entry=tags">tag</a>, a <a href="/demo/all?entry=collections">collection</a>, your saved articles, or your starred items keeps that scope, so you can look within one newsletter instead of across everything.</p>

    <p>Try it here: press <kbd>/</kbd> and search for <em>newsletter</em>.</p>

    <p>Can&rsquo;t think of the right words? Ask your <a href="/demo/all?entry=mcp-server">AI assistant</a> to &ldquo;find the article I read last month about sourdough starters.&rdquo;</p>
  `,
};

export default article;
