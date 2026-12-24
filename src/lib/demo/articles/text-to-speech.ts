import { type DemoArticle } from "./types";
import { LION_READER_REPO_URL } from "@/lib/github-issue";

const article: DemoArticle = {
  id: "text-to-speech",
  subscriptionId: "reading-experience",
  type: "web",
  url: `${LION_READER_REPO_URL}/pull/15`,
  title: "Listen to Any Article",
  author: null,
  summary:
    "Press Listen and Lion Reader reads any article aloud in a natural voice, highlighting along as it goes, and can keep playing with your screen locked.",
  publishedAt: new Date("2026-12-17T01:00:00Z"),
  score: 220,
  starred: true,
  summaryHtml: `<p>Press <strong>Listen</strong> on any article to hear it read aloud with paragraph highlighting, skipping, speed control, lock-screen controls, and automatic continuation to the next article. Voices are Cloud, Downloaded (offline) or Built-in. Privacy details vary by voice type.</p>`,
  summaryModelId: "claude-sonnet-5",
  summaryGeneratedAt: new Date("2026-12-06"),
  contentHtml: `
    <p>Sometimes you want to listen instead of read &mdash; while cooking, commuting, or just giving your eyes a rest. Press <strong>Listen</strong> (the speaker icon) in the action bar at the bottom of any article &mdash; including newsletters and saved pages &mdash; and Lion Reader reads it aloud in a natural-sounding voice, highlighting each paragraph as it goes. Press it again to turn narration off. Try it on this one.</p>

    <h3>Follow Along or Put Your Phone Away</h3>

    <p>The current paragraph stays highlighted and in view as narration plays. Tap any paragraph to jump there. <strong>Listen</strong> starts from the first paragraph on your screen, so you can scroll to where you want to begin, and an article you&rsquo;ve read some of opens where you stopped. Or tap a paragraph before you press it: it&rsquo;s highlighted, and narration begins there. Tap it again to clear it. The highlight is also a handy way to keep your place while you read. Skip ahead or back a paragraph at a time, and speed it up or slow it down to suit you. Or put your phone in your pocket and pause and skip from your lock screen, your headphones, or your keyboard&rsquo;s media keys.</p>

    <p>When an article ends, Lion Reader opens the next one in your list and keeps reading, so you can listen through a whole feed hands-free. You can turn this off in Settings if you&rsquo;d rather it stop after each article.</p>

    <h3>Choose Your Voice</h3>

    <ul>
      <li><strong>Cloud Voices</strong> &mdash; the most natural-sounding option, included with no extra account, the default, and what this demo uses. How much you can listen each day depends on your <a href="/pricing">plan</a>; you can also connect your own account with a voice provider for more voices.</li>
      <li><strong>Downloaded Voices</strong> &mdash; for when you&rsquo;d rather nothing leave your device. Download one once and it works offline.</li>
      <li><strong>Built-in Voices</strong> &mdash; the voices your browser already has, with no setup at all.</li>
    </ul>

    <p>Cloud and Downloaded Voices keep playing with your screen locked. Pick your voice in Settings.</p>

    <p>Equations are read as words, like &ldquo;x squared&rdquo; or &ldquo;a over b.&rdquo;</p>

    <details>
      <summary>What gets sent where</summary>
      <p>With Cloud Voices, only the text being read is sent to the voice provider, a passage at a time. With Downloaded Voices, nothing leaves your device. Built-in Voices marked &ldquo;online&rdquo; are run by your browser&rsquo;s maker. The <a href="/privacy">privacy policy</a> lists the providers.</p>
    </details>
  `,
};

export default article;
