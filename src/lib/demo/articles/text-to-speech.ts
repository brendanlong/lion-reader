import { type DemoArticle } from "./types";

const article: DemoArticle = {
  id: "text-to-speech",
  subscriptionId: "reading-experience",
  type: "web",
  url: "https://github.com/brendanlong/lion-reader/pull/15",
  title: "Listen to Any Article",
  author: null,
  summary:
    "Press Listen and Lion Reader reads any article aloud in a natural voice, highlighting along as it goes, and can keep playing with your screen locked.",
  publishedAt: new Date("2025-12-27T18:00:00Z"),
  score: 220,
  starred: true,
  summaryHtml: `<p>Pressing <strong>Listen</strong> on any article reads it aloud in a natural voice while highlighting each paragraph, with controls to jump between paragraphs and change speed. Choose from cloud, downloaded, or built-in voices, and turn on AI text processing to expand abbreviations without changing the article&rsquo;s meaning.</p>`,
  summaryModelId: "claude-sonnet-5",
  summaryGeneratedAt: new Date("2026-10-03"),
  contentHtml: `
    <p>Sometimes you want to listen instead of read &mdash; while cooking, commuting, or just giving your eyes a rest. Press <strong>Listen</strong> (the speaker icon) at the top of any article &mdash; including newsletters and saved pages &mdash; and Lion Reader reads it aloud in a natural-sounding voice, highlighting each paragraph as it goes. Try it on this one.</p>

    <h3>Follow Along or Put Your Phone Away</h3>

    <p>The current paragraph stays highlighted and in view as narration plays. Tap any paragraph to jump there, skip ahead or back a paragraph at a time, and speed it up or slow it down to suit you. Or put your phone in your pocket and pause and skip from your lock screen, your headphones, or your keyboard&rsquo;s media keys.</p>

    <h3>Choose Your Voice</h3>

    <ul>
      <li><strong>Cloud Voices</strong> &mdash; the most natural-sounding option, included with no extra account, and what this demo uses. You can also connect your own account with a voice provider for more voices.</li>
      <li><strong>Downloaded Voices</strong> &mdash; for when you&rsquo;d rather nothing leave your device. Download one once and it works offline.</li>
      <li><strong>Built-in Voices</strong> &mdash; the voices your browser already has, with no setup at all.</li>
    </ul>

    <p>Cloud and Downloaded Voices keep playing with your screen locked. Pick your voice in Settings.</p>

    <h3>Clean Up Abbreviations with AI</h3>

    <p>Some writing doesn&rsquo;t sound right read aloud word for word. Turn on <strong>AI text processing</strong> and Lion Reader first rewrites the article for listening &mdash; &ldquo;Dr. Smith&rdquo; becomes &ldquo;Doctor Smith,&rdquo; &ldquo;5 ms&rdquo; becomes &ldquo;5 milliseconds&rdquo; &mdash; without summarizing it or changing its meaning. It&rsquo;s off by default.</p>

    <details>
      <summary>What gets sent where</summary>
      <p>With Cloud Voices, only the text being read is sent to the voice provider, a passage at a time. With Downloaded Voices, nothing leaves your device. Built-in Voices marked &ldquo;online&rdquo; are run by your browser&rsquo;s maker. With any voice, turning on AI text processing also sends the article to an AI model first. The <a href="/privacy">privacy policy</a> lists the providers.</p>
    </details>
  `,
};

export default article;
