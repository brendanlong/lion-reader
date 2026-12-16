import { type DemoArticle } from "./types";

// Feed Types
import rssAtom from "./rss-atom";
import emailNewsletters from "./email-newsletters";
import saveForLater from "./save-for-later";
import fileUpload from "./file-upload";
import pdfs from "./pdfs";
import books from "./books";

// Reading Experience
import fullContent from "./full-content";
import appearance from "./appearance";
import unreadCounts from "./unread-counts";
import textToSpeech from "./text-to-speech";
import aiSummaries from "./ai-summaries";
import keyboardShortcuts from "./keyboard-shortcuts";
import performance from "./performance";

// Organization & Search
import search from "./search";
import tags from "./tags";
import opml from "./opml";
import collections from "./collections";

// Integrations & Sync
import googleReaderApi from "./google-reader-api";
import mcpServer from "./mcp-server";
import discordBot from "./discord-bot";
import browserExtension from "./browser-extension";
import wallabagApi from "./wallabag-api";
import plugins from "./plugins";
import pwa from "./pwa";

// About
import welcome from "./welcome";
import openSource from "./open-source";
import authSecurity from "./auth-security";

const FEATURE_ARTICLES: DemoArticle[] = [
  // Feed Types
  rssAtom,
  emailNewsletters,
  saveForLater,
  fileUpload,
  pdfs,
  books,
  // Reading Experience
  fullContent,
  appearance,
  unreadCounts,
  textToSpeech,
  aiSummaries,
  keyboardShortcuts,
  performance,
  // Organization & Search
  search,
  tags,
  opml,
  collections,
  // Integrations & Sync
  googleReaderApi,
  mcpServer,
  discordBot,
  browserExtension,
  wallabagApi,
  plugins,
  pwa,
  // About
  openSource,
  authSecurity,
];

/** Welcome is the overview of every feature, so it is as new as the newest of them. */
const newestFeatureUpdate = new Date(
  Math.max(...FEATURE_ARTICLES.map((article) => article.publishedAt.getTime()))
);

export const DEMO_ARTICLES: DemoArticle[] = [
  { ...welcome, publishedAt: newestFeatureUpdate },
  ...FEATURE_ARTICLES,
];

export type { DemoArticle } from "./types";
