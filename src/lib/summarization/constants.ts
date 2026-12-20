/**
 * Shared constants for summarization functionality.
 *
 * These are used by both the server service and frontend settings UI.
 */

import type { TextAiProvider } from "@/lib/ai/providers";

/**
 * Default summarization model per provider, as `provider:model` references.
 * The effective default is the first configured provider's entry, in
 * {@link SUMMARIZATION_PROVIDER_PRIORITY} order.
 */
export const DEFAULT_SUMMARIZATION_MODELS: Record<TextAiProvider, string> = {
  anthropic: "anthropic:claude-sonnet-5",
  cerebras: "cerebras:gpt-oss-120b",
  openrouter: "openrouter:openai/gpt-oss-120b",
};

/**
 * Provider preference order for the default summarization model when the user
 * hasn't picked one. Cerebras runs gpt-oss far faster than Anthropic, and most
 * users prefer the fastest possible summaries over minor quality gains, so it
 * comes first. OpenRouter is
 * last: it can reach the others, so someone holding a direct key meant to use
 * it, and adding a server OpenRouter key doesn't change anyone's default.
 */
export const SUMMARIZATION_PROVIDER_PRIORITY: TextAiProvider[] = [
  "cerebras",
  "anthropic",
  "openrouter",
];

/**
 * Models listed first in the summarization picker (when their provider is
 * configured), so the long OpenRouter catalog has sane starting points.
 * Every provider's default is also suggested.
 */
export const SUGGESTED_SUMMARIZATION_MODELS: string[] = [
  ...SUMMARIZATION_PROVIDER_PRIORITY.map((provider) => DEFAULT_SUMMARIZATION_MODELS[provider]),
  "openrouter:~google/gemini-flash-latest",
  "openrouter:~anthropic/claude-sonnet-latest",
  "openrouter:~deepseek/deepseek-v4-flash-latest",
];

/**
 * Default summarization model when no provider is known to be configured
 * (e.g. as a frontend fallback before the models query resolves).
 */
export const DEFAULT_SUMMARIZATION_MODEL = DEFAULT_SUMMARIZATION_MODELS.cerebras;

/**
 * Default maximum words for generated summaries.
 */
export const DEFAULT_SUMMARIZATION_MAX_WORDS = 150;

/** The largest max words a user may set. */
export const MAX_SUMMARIZATION_MAX_WORDS = 10000;

/** The longest custom summarization prompt a user may set, in characters. */
export const MAX_SUMMARIZATION_PROMPT_LENGTH = 10000;
