import { type DemoArticle } from "./types";
import { LION_READER_REPO_URL } from "@/lib/github-issue";

const article: DemoArticle = {
  id: "unread-counts",
  subscriptionId: "reading-experience",
  type: "web",
  url: `${LION_READER_REPO_URL}/pull/2482`,
  title: "Read Without Unread Counts",
  author: null,
  summary:
    "Turn off the numbers next to your feeds and tags, so your reader feels like a list of things to enjoy instead of a pile of chores.",
  publishedAt: new Date("2026-12-16T12:00:00Z"),
  score: 65,
  starred: false,
  summaryHtml: `<p>Lion Reader lets you turn off the unread numbers beside feeds and tags, so the sidebar lists what you <em>could</em> read rather than what you <em>owe</em>. Hide caught-up feeds, group busy ones under tags, and choose when articles count as read; settings are per device.</p>`,
  summaryModelId: "claude-sonnet-5-5",
  summaryGeneratedAt: new Date("2026-12-16"),
  contentHtml: `
    <p>A number next to every feed turns your reader into an inbox: each one is a pile of articles you haven&rsquo;t gotten to yet, and it only grows. You can turn the numbers off. Your feeds and tags stay right where they are, so the sidebar becomes a list of things you <em>could</em> read, not things you <em>owe</em>.</p>

    <p>On the web, switch off <strong>Show unread counts</strong> under Settings &rarr; Appearance &rarr; Sidebar. Try it below and watch the numbers in the sidebar disappear. In the Android app, it&rsquo;s <strong>Show unread counts</strong> in Settings. Each browser and phone keeps its own choice, so you can keep the counts at your desk and hide them on your phone. Lion Reader still keeps track of what you&rsquo;ve read, so if you turn the counts back on, they&rsquo;re up to date.</p>

    <h3>Only Show Feeds With Something New</h3>

    <p>Hiding the counts pairs well with hiding the feeds and tags you&rsquo;ve caught up on. On the web, the eye button next to <strong>Feeds</strong> in the sidebar switches between all your feeds and tags and only the ones with unread articles, which is the default. In the Android app, turn on <strong>Hide feeds and tags with no unread articles</strong>. A feed comes back once it has something new, so a glance at the sidebar shows you what&rsquo;s new without saying how much.</p>

    <h3>Keep Busy Feeds From Crowding Out Quiet Ones</h3>

    <p>A site that posts ten times a day can bury the blog that posts once a month. Put your busiest feeds under their own <a href="/demo/all?entry=tags">tag</a>, and open a tag or a single feed when you want just those articles.</p>

    <h3>Decide What Counts as Read</h3>

    <p>By default, an article is marked read when you open it. Under Settings &rarr; Reading &rarr; Mark as Read (or <strong>Mark articles read when</strong> in the Android app&rsquo;s Settings), you can have that wait until you&rsquo;ve finished it, or never happen unless you mark it yourself. And if a backlog builds up anyway, <strong>Mark all as read</strong> clears a feed, a tag, or everything at once.</p>

    <p>The idea for this setting came from dynomight&rsquo;s <a href="https://dynomight.net/feed-readers/">Feed readers have colossal screaming design issues</a>, whose first law of feed readers is &ldquo;Thou shalt not have unread counts.&rdquo;</p>
  `,
};

export default article;
