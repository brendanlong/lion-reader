import { type DemoArticle } from "./types";
import { WALLABAG_ANDROID_APP_URL, WALLABAG_IOS_APP_URL } from "@/lib/app-listings";
import { LION_READER_REPO_URL } from "@/lib/github-issue";

const article: DemoArticle = {
  id: "wallabag-api",
  subscriptionId: "integrations",
  type: "web",
  url: `${LION_READER_REPO_URL}/pull/652`,
  title: "Save from Your Phone with Wallabag",
  author: null,
  summary:
    "Use the free Wallabag app on Android or iOS to save links to Lion Reader from any app's share menu.",
  publishedAt: new Date("2026-10-06T04:49:50Z"),
  score: 30,
  starred: false,
  summaryHtml: `<p>Lion Reader works with the free Wallabag apps for Android and iOS, letting you save links from any share menu. Sign in with your Lion Reader account, no Wallabag account needed. You can browse, star, archive and delete saved articles, read offline, and sync tags as collections. Setup is under Settings &rarr; Integrations.</p>`,
  summaryModelId: "claude-sonnet-5",
  summaryGeneratedAt: new Date("2026-12-06"),
  contentHtml: `
    <p>Lion Reader works with the free <a href="https://wallabag.org/" target="_blank" rel="noopener noreferrer">Wallabag</a> read-it-later apps for <a href="${WALLABAG_ANDROID_APP_URL}" target="_blank" rel="noopener noreferrer">Android</a> and <a href="${WALLABAG_IOS_APP_URL}" target="_blank" rel="noopener noreferrer">iOS</a>. Once connected, tap <strong>Share</strong> in your browser, your social media app, or anywhere else, pick Wallabag, and the link is saved to Lion Reader. You don&rsquo;t need a Wallabag account; the app signs in with your Lion Reader account.</p>

    <p>On iPhone and iPad, this is the easiest way to save from the share menu, since an <a href="/demo/all?entry=pwa">installed Lion Reader</a> can only receive shares on Android. You can also browse, star, archive (mark read), and delete your <a href="/demo/all?entry=save-for-later">saved articles</a> from inside the app, with changes synced back to Lion Reader, and read them offline. Tags you add in the app file the article into a <a href="/demo/all?entry=collections">collection</a> of the same name, and your collections show up in the app as tags.</p>

    <p>The Wallabag app shows only saved articles. For everything else, use Lion Reader itself on your phone, or <a href="/demo/all?entry=google-reader-api">your favorite RSS app</a>.</p>

    <details>
      <summary>How to set it up</summary>
      <p>The setup details are in Lion Reader under <strong>Settings &rarr; Integrations</strong>. On Android, scan the QR code there (or tap the link next to it) and the app fills in most of the setup for you &mdash; enter your password and check that the username is your email. On iOS, copy the server URL, client ID, and client secret from the same section into the app, along with your email and password. If you sign in with an account like Google or Apple, set a password in Security settings first.</p>
    </details>
  `,
};

export default article;
