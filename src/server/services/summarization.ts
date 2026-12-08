/**
 * Summarization service for AI-powered article summaries.
 *
 * Uses any text provider in the registry (`@/lib/ai/providers`) to generate
 * concise summaries of articles. Summaries are cached by content hash for
 * deduplication across entries.
 */

import { createHash } from "crypto";
import { and, eq } from "drizzle-orm";
import type { TRPCError } from "@trpc/server";
import * as Sentry from "@sentry/nextjs";
import type { db as dbType } from "@/server/db";
import { entrySummaries, type User } from "@/server/db/schema";
import { errors, getAppErrorCode, markReported } from "@/server/errors";
import { generateUuidv7 } from "@/lib/uuidv7";
import { logger } from "@/lib/logger";
import { sanitizeEntryHtml, sanitizeEntryHtmlAsync } from "@/server/html/sanitize";
import { markdownToHtmlAsync } from "@/server/markdown";
import { parseFragment, serialize } from "parse5";
import { htmlToPlainText } from "@/server/html/strip-html";
import { normalizeModelRef, parseModelRef } from "@/lib/ai/model-ref";
import { aiProviderName, isTextAiProvider } from "@/lib/ai/providers";
import {
  generateChatCompletion,
  getAvailableProviders,
  isTextModelAllowed,
  planIncludesFeature,
  TextGenerationError,
  UnreadableApiKeyError,
  type AiProviderKeys,
} from "@/server/services/ai-providers";
import { getOwnedEntryRawContent } from "@/server/services/entry-reads";
import { getUserApiKeys } from "@/server/services/user-api-keys";
import {
  DEFAULT_SUMMARIZATION_MODELS,
  SUMMARIZATION_PROVIDER_PRIORITY,
  DEFAULT_SUMMARIZATION_MAX_WORDS,
} from "@/lib/summarization/constants";

/**
 * Current prompt version. Increment this when changing the prompt
 * to invalidate cached summaries.
 */
export const CURRENT_PROMPT_VERSION = 3;

/**
 * Maximum content length to send to the LLM (in characters).
 * ~50,000 characters is roughly 12,500 tokens.
 */
const MAX_CONTENT_LENGTH = 50000;

/**
 * Maximum tokens for the summary response.
 *
 * The OpenAI-compatible providers get a higher cap because reasoning models
 * (gpt-oss) spend part of the completion budget on reasoning tokens before
 * emitting the summary; a 1024 cap can truncate mid-reasoning.
 */
const MAX_OUTPUT_TOKENS_ANTHROPIC = 1024;
const MAX_OUTPUT_TOKENS_OPENAI_COMPAT = 4096;

/**
 * Gets the configured max words for summaries.
 * Priority: user setting > environment variable > default.
 */
export function getMaxWords(userMaxWords?: number | null): number {
  if (userMaxWords && userMaxWords > 0) {
    return userMaxWords;
  }
  const envValue = process.env.SUMMARIZATION_MAX_WORDS;
  if (envValue) {
    const parsed = parseInt(envValue, 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_SUMMARIZATION_MAX_WORDS;
}

/**
 * The default summarization prompt template.
 * Exported for use in the frontend as a placeholder/default.
 */
export const DEFAULT_SUMMARIZATION_PROMPT = `You will be summarizing content from a blog post or web page for display in an RSS reader app. Your goal is to create a concise, informative summary that captures the main points and helps readers quickly understand what the content is about.

Here is the content to summarize:

<content>
{{content}}
</content>

Your summary should be no longer than {{maxWords}} words.

Please follow these guidelines when creating your summary:

- Focus on the main topic, key points, and most important takeaways from the content
- Include any significant conclusions, findings, or recommendations if present
- Maintain a neutral, informative tone
- Avoid including minor details, tangential information, or excessive examples
- Do not include your own opinions or commentary
- If the content contains multiple distinct sections or topics, briefly mention each main topic
- Write in clear, straightforward language that is easy to scan quickly
- Ensure the summary is self-contained and understandable without needing to read the full content
- Format your summary using Markdown for better readability (use bullet points, bold text, etc. where appropriate)
- Don't include a title (the article already has one: {{title}})

Your summary must not exceed {{maxWords}} words. If the content is very short and already concise, your summary may be shorter than the maximum length.

Write your summary inside <summary> tags.`;

/**
 * Builds the user prompt for summarization.
 * Uses the user's custom prompt if provided, otherwise falls back to the default.
 * Template variables: {{content}}, {{title}}, {{maxWords}}
 */
export function buildSummarizationPrompt(
  content: string,
  title: string,
  options?: { userMaxWords?: number | null; userPrompt?: string | null }
): string {
  const maxWords = getMaxWords(options?.userMaxWords);
  const template = options?.userPrompt || DEFAULT_SUMMARIZATION_PROMPT;

  // Single pass with a function replacement, NOT sequential string replaceAll:
  // string replacements interpret `$&`, `` $` ``, `$'` etc. in the replacement,
  // so article content containing `$` patterns would splice in template
  // fragments. A single regex pass also prevents content substituted for one
  // placeholder from injecting into a later placeholder's slot.
  const substitutions: Record<string, string> = {
    "{{content}}": content,
    "{{title}}": title,
    "{{maxWords}}": String(maxWords),
  };
  return template.replaceAll(
    /\{\{(?:content|title|maxWords)\}\}/g,
    (match) => substitutions[match]
  );
}

/**
 * Hashes the effective summarization prompt so cached summaries can detect when
 * the user changes their custom prompt (or clears it back to the default).
 * Falls back to the default template when the user has no custom prompt, so a
 * custom prompt that matches the default hashes the same as no custom prompt.
 */
export function hashPrompt(userPrompt?: string | null): string {
  const template = userPrompt || DEFAULT_SUMMARIZATION_PROMPT;
  return createHash("sha256").update(template, "utf8").digest("hex");
}

/**
 * Extracts the summary from the LLM response.
 * Looks for content within <summary> tags, falling back to the full text.
 */
function extractSummaryFromResponse(responseText: string): string {
  // Try to extract content from <summary> tags
  const summaryMatch = responseText.match(/<summary>([\s\S]*?)<\/summary>/);
  if (summaryMatch) {
    return summaryMatch[1].trim();
  }

  // Fallback: return the full response text (for robustness)
  return responseText.trim();
}

/**
 * Prepares HTML content for summarization.
 * Converts to plain text and truncates if necessary.
 */
function prepareContentForSummarization(htmlContent: string): string {
  // Convert HTML to plain text
  const plainText = htmlToPlainText(htmlContent);

  // Truncate if too long
  if (plainText.length > MAX_CONTENT_LENGTH) {
    return plainText.substring(0, MAX_CONTENT_LENGTH) + "\n\n[Content truncated due to length]";
  }

  return plainText;
}

/**
 * Generates a summary with `modelId`, which the caller has checked can be
 * used ({@link isSummarizationModelUsable}).
 *
 * @param content - Plain text content to summarize
 * @returns The summary as sanitized HTML (converted from Markdown)
 * @throws if the provider call fails
 */
async function generateSummary(
  content: string,
  title: string,
  options: {
    keys: AiProviderKeys;
    modelId: string;
    userMaxWords?: number | null;
    userPrompt?: string | null;
  }
): Promise<string> {
  const modelRef = parseModelRef(options.modelId);
  const responseText = await generateChatCompletion(modelRef, options.keys, "summaries", {
    userPrompt: buildSummarizationPrompt(content, title, {
      userMaxWords: options.userMaxWords,
      userPrompt: options.userPrompt,
    }),
    maxTokens:
      modelRef.provider === "anthropic"
        ? MAX_OUTPUT_TOKENS_ANTHROPIC
        : MAX_OUTPUT_TOKENS_OPENAI_COMPAT,
    // Summarizing needs no reasoning, which gpt-oss bills as output tokens
    // and makes the summary slower; "low" is the least it accepts.
    ...(modelRef.provider !== "anthropic" ? { reasoningEffort: "low" as const } : {}),
  });

  if (!responseText) {
    throw new Error("Empty response from summarization model");
  }

  // Extract summary from <summary> tags and convert Markdown to HTML. The
  // renderer passes raw HTML through, and the summary is rendered via
  // dangerouslySetInnerHTML, so sanitize before storing/returning it.
  const markdownSummary = extractSummaryFromResponse(responseText);
  return sanitizeSummaryHtml(await markdownToHtmlAsync(markdownSummary));
}

/** Whether `modelId` can summarize on `keys`: the plan includes it and the model can be used. */
async function isSummarizationModelUsable(
  modelId: string,
  keys?: AiProviderKeys
): Promise<boolean> {
  return (
    planIncludesFeature(keys, parseModelRef(modelId).provider, "summaries") &&
    (await isTextModelAllowed(modelId, keys))
  );
}

/**
 * Checks if summarization is available: the model it would use can be used
 * (see `isModelAllowed`).
 */
export async function isSummarizationAvailable(
  keys?: AiProviderKeys,
  userModel?: string | null
): Promise<boolean> {
  return isSummarizationModelUsable(await getSummarizationModelId(userModel, keys), keys);
}

/**
 * Gets the model ID for summarization as a `provider:model` reference
 * (legacy stored values may be bare Anthropic IDs — parse with
 * `parseModelRef`).
 *
 * Priority: user setting > `SUMMARIZATION_MODEL` env var > the default model
 * of the first configured provider (see SUMMARIZATION_PROVIDER_PRIORITY),
 * each only if it can be used (see `isModelAllowed`).
 */
export async function getSummarizationModelId(
  userModel?: string | null,
  keys?: AiProviderKeys
): Promise<string> {
  if (
    userModel &&
    isTextAiProvider(parseModelRef(userModel).provider) &&
    (await isTextModelAllowed(userModel, keys))
  ) {
    return userModel;
  }
  const envModel = process.env.SUMMARIZATION_MODEL;
  if (envModel && (await isTextModelAllowed(envModel, keys))) {
    return envModel;
  }
  const available = getAvailableProviders(keys);
  for (const provider of SUMMARIZATION_PROVIDER_PRIORITY) {
    const model = DEFAULT_SUMMARIZATION_MODELS[provider];
    if (available.includes(provider) && (await isTextModelAllowed(model, keys))) {
      return model;
    }
  }
  // Nothing usable means summarization fails anyway, so the value is nominal.
  const provider =
    SUMMARIZATION_PROVIDER_PRIORITY.find((p) => available.includes(p)) ??
    SUMMARIZATION_PROVIDER_PRIORITY[0];
  return DEFAULT_SUMMARIZATION_MODELS[provider];
}

/**
 * A summary as the HTML it is served as: sanitized, like entry bodies, and
 * first made a balanced fragment. The model can write raw HTML, which Markdown
 * passes through, and the sanitizer streams (it never closes what the input
 * left open). The web gives a summary its own container, but the native app
 * puts it in one document ahead of the article body, where an unclosed `<b>`
 * or `<table>` would take the body over. Balancing happens before sanitizing,
 * so the sanitizer's output is still what's served.
 */
export function sanitizeSummaryHtml(html: string): string {
  return sanitizeEntryHtml(serialize(parseFragment(html))) ?? "";
}

/**
 * The error to answer a failed generation with, and whether it's ours to look
 * into (reported to Sentry, with the provider's error, which the client never
 * sees). The provider's own message is shown only when the user's key made the
 * call — on the server's key it may describe the operator's account.
 */
function summaryFailure(error: unknown): { error: TRPCError; report: boolean } {
  if (getAppErrorCode(error) === "QUOTA_EXCEEDED") {
    return { error: error as TRPCError, report: false };
  }
  if (error instanceof UnreadableApiKeyError) {
    // Reported when the key failed to decrypt.
    return { error: errors.aiProviderKeyUnreadable(error.message), report: false };
  }
  if (!(error instanceof TextGenerationError)) {
    // Our own (e.g. no key configured, an empty response).
    const message = error instanceof Error ? error.message : "Unknown error";
    return {
      error: errors.internal(`Failed to generate summary: ${message}`),
      report: true,
    };
  }
  const provider = aiProviderName(error.provider);
  if (error.failure === "busy") {
    return { error: errors.aiProviderBusy(provider), report: false };
  }
  if (!error.usedUserKey) {
    return {
      error: errors.internal("Failed to generate summary. Please try again later."),
      report: true,
    };
  }
  if (error.failure === "rejected") {
    return {
      error: errors.aiProviderRejected(provider, error.providerMessage),
      report: false,
    };
  }
  return {
    error: errors.internal(`Failed to generate summary: ${error.providerMessage}`),
    report: true,
  };
}

/** The user's summary settings, as stored on their row. */
type SummarySettings = Pick<
  User,
  "summarizationModel" | "summarizationMaxWords" | "summarizationPrompt"
>;

interface GetEntrySummaryParams {
  entryId: string;
  /**
   * Which content version to summarize:
   * - `true`: full content (error if not fetched yet)
   * - `false`: feed content only
   * - `undefined`: any cached summary, preferring full content's, otherwise
   *   feed content
   */
  useFullContent?: boolean;
  /** Skip the cache and generate again (the user clicked "Regenerate"). */
  regenerate?: boolean;
}

interface EntrySummary {
  /** Sanitized HTML. */
  summary: string;
  cached: boolean;
  modelId: string;
  generatedAt: Date | null;
  /** True if the current settings differ from those that generated this summary. */
  settingsChanged: boolean;
}

/**
 * An entry's summary: the stored one for its content (one per user and
 * content hash) unless it's stale or `regenerate` is set, otherwise a new one
 * from the model, stored for next time.
 *
 * @throws entryNotFound if the user can't see the entry
 */
export async function getEntrySummary(
  db: typeof dbType,
  userId: string,
  settings: SummarySettings,
  params: GetEntrySummaryParams
): Promise<EntrySummary> {
  const keys = await getUserApiKeys(userId);

  const currentModelId = await getSummarizationModelId(settings.summarizationModel, keys);
  const currentMaxWords = getMaxWords(settings.summarizationMaxWords);
  const currentPromptHash = hashPrompt(settings.summarizationPrompt);

  /**
   * Whether the settings used to generate a cached summary differ from the
   * user's current settings. `maxWords`/`promptHash` are only compared when
   * present so summaries cached before these columns existed (null) aren't
   * reported as stale. See #824.
   */
  const isSettingsChanged = (record: typeof entrySummaries.$inferSelect): boolean => {
    const promptVersionChanged = record.promptVersion !== CURRENT_PROMPT_VERSION;
    // Compare as normalized provider:model refs so summaries cached under a
    // legacy bare Anthropic ID (e.g. "claude-sonnet-5") aren't reported stale
    // against the same model's new prefixed form.
    const modelChanged =
      record.modelId !== null &&
      normalizeModelRef(record.modelId) !== normalizeModelRef(currentModelId);
    const maxWordsChanged = record.maxWords !== null && record.maxWords !== currentMaxWords;
    const promptChanged = record.promptHash !== null && record.promptHash !== currentPromptHash;
    return promptVersionChanged || modelChanged || maxWordsChanged || promptChanged;
  };

  const selectSummary = async (hash: string) =>
    (
      await db
        .select()
        .from(entrySummaries)
        .where(and(eq(entrySummaries.userId, userId), eq(entrySummaries.contentHash, hash)))
        .limit(1)
    )[0];

  const toCachedResult = (record: typeof entrySummaries.$inferSelect): EntrySummary => ({
    // Sanitize on read with the *current* rules. Cached summaries are stored
    // already-sanitized, but re-sanitizing here means a rules change (e.g. one
    // that closes a sanitizer hole) reaches every stored summary on the next
    // read, with no version column or migration — unlike large entry bodies,
    // summaries are small enough that re-sanitizing on each read is cheaper
    // than tracking staleness.
    summary: record.summaryText ? sanitizeSummaryHtml(record.summaryText) : "",
    cached: true,
    modelId: record.modelId || "unknown",
    generatedAt: record.generatedAt,
    settingsChanged: isSettingsChanged(record),
  });

  // Check if summarization is available (user key or server key, any provider)
  if (!(await isSummarizationModelUsable(currentModelId, keys))) {
    throw errors.aiNotConfigured();
  }

  // Fetch the entry with the same visibility rule the entry list applies
  const entry = await getOwnedEntryRawContent(db, userId, params.entryId);

  let sourceContent: string;
  let contentHash: string;
  /**
   * The `(userId, contentHash)` row the `undefined` branch already looked up,
   * carried forward so the generation path below doesn't re-run the
   * byte-identical query.
   */
  let cachedFeedSummary: { record: typeof entrySummaries.$inferSelect | undefined } | undefined;

  if (params.useFullContent === true) {
    if (!entry.fullContentCleaned) {
      throw errors.validation("Full content has not been fetched for this entry");
    }
    if (!entry.fullContentHash) {
      throw errors.validation("Full content hash is not available for this entry");
    }
    sourceContent = entry.fullContentCleaned;
    contentHash = entry.fullContentHash;
  } else if (params.useFullContent === false) {
    sourceContent = entry.contentCleaned || entry.contentOriginal || "";
    contentHash = entry.contentHash;
  } else {
    // Return whichever cached summary exists, preferring full content's.
    // `regenerate` means the caller explicitly asked to skip the cache, so
    // don't serve (or even look up) a stored summary here — fall through to
    // generating from feed content.
    if (!params.regenerate && entry.fullContentHash) {
      const fullRecord = await selectSummary(entry.fullContentHash);
      if (fullRecord?.summaryText) {
        return toCachedResult(fullRecord);
      }
    }

    const feedRecord = await selectSummary(entry.contentHash);
    if (!params.regenerate && feedRecord?.summaryText) {
      return toCachedResult(feedRecord);
    }

    // No usable cached summary — generate from feed content
    sourceContent = entry.contentCleaned || entry.contentOriginal || "";
    contentHash = entry.contentHash;
    cachedFeedSummary = { record: feedRecord };
  }

  const summaryRecord = cachedFeedSummary
    ? cachedFeedSummary.record
    : await selectSummary(contentHash);

  // Serve the stored summary unless a built-in prompt change made it stale or
  // the caller asked to regenerate.
  if (
    summaryRecord?.summaryText &&
    summaryRecord.promptVersion === CURRENT_PROMPT_VERSION &&
    !params.regenerate
  ) {
    return toCachedResult(summaryRecord);
  }

  // Summarize what the reader sees: sanitized the way the read path sanitizes
  // it (the raw columns hold markup the page never shows), as plain text.
  // Content with nothing left isn't worth a model call.
  const preparedContent = prepareContentForSummarization(
    (await sanitizeEntryHtmlAsync(sourceContent)) ?? ""
  );
  if (!preparedContent) {
    throw errors.validation("Entry has no content to summarize");
  }

  // A failure stores nothing: summaries are only generated when the user asks
  // (and this is rate-limited), so asking again simply tries again.
  try {
    const summaryText = await generateSummary(preparedContent, entry.title ?? "", {
      keys,
      modelId: currentModelId,
      userMaxWords: settings.summarizationMaxWords,
      userPrompt: settings.summarizationPrompt,
    });

    const summary = {
      summaryText,
      modelId: currentModelId,
      promptVersion: CURRENT_PROMPT_VERSION,
      maxWords: currentMaxWords,
      promptHash: currentPromptHash,
      generatedAt: new Date(),
    };
    // Two requests for the same (user, content) at once — a double-click, or
    // the web client and MCP together — both get here; the
    // `(user_id, content_hash)` unique constraint keeps one row.
    await db
      .insert(entrySummaries)
      .values({ id: generateUuidv7(), userId, contentHash, createdAt: new Date(), ...summary })
      .onConflictDoUpdate({
        target: [entrySummaries.userId, entrySummaries.contentHash],
        set: summary,
      });

    return {
      summary: summaryText,
      cached: false,
      modelId: currentModelId,
      generatedAt: summary.generatedAt,
      settingsChanged: false,
    };
  } catch (error) {
    const failure = summaryFailure(error);
    if (failure.report || getAppErrorCode(error) !== "QUOTA_EXCEEDED") {
      logger.error("Summary generation failed", {
        contentHash,
        modelId: currentModelId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (failure.report) {
      // The thrown error carries only our code; the provider's error is here.
      Sentry.captureException(error, {
        tags: { source: "summarization" },
        extra: { userId, modelId: currentModelId },
      });
      markReported(failure.error);
    }
    throw failure.error;
  }
}
