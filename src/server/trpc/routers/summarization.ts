/**
 * Summarization Router
 *
 * Handles AI-powered article summarization, on any text provider in the
 * registry (`@/lib/ai/providers`) the user or server has a key for.
 */

import { z } from "zod";

import {
  createTRPCRouter,
  confirmedProtectedProcedure as protectedProcedure,
  expensiveScopedProtectedProcedure,
  scopedProtectedProcedure,
} from "../trpc";
import { aiModelListSchema, uuidSchema } from "../validation";
import {
  getEntrySummary,
  getSummarizationModelId,
  isSummarizationAvailable,
  DEFAULT_SUMMARIZATION_PROMPT,
} from "@/server/services/summarization";
import { isModelAllowed, listAllModels } from "@/server/services/ai-providers";
import { getUserApiKeys, getUserKeyAvailability } from "@/server/services/user-api-keys";
import { OAUTH_SCOPES } from "@/server/oauth/utils";

// ============================================================================
// Validation Schemas
// ============================================================================

/**
 * Input for summary generation.
 */
const generateInputSchema = z.object({
  entryId: uuidSchema,
  /**
   * Controls which content version to summarize:
   * - `true`: Summarize full content (error if not fetched yet)
   * - `false`: Summarize feed content only
   * - `undefined`/omitted: Return cached summary if available, otherwise summarize feed content
   */
  useFullContent: z.boolean().optional(),
  /**
   * When true, skip the cache and regenerate the summary even if one exists.
   * Used when the user explicitly clicks "Regenerate" (e.g., after changing model/settings).
   */
  regenerate: z.boolean().optional(),
});

// ============================================================================
// Output Schemas
// ============================================================================

/**
 * Summary generation result schema.
 */
const generateOutputSchema = z.object({
  summary: z.string(),
  cached: z.boolean(),
  modelId: z.string(),
  generatedAt: z.date().nullable(),
  /** True if current settings differ from what was used to generate this summary */
  settingsChanged: z.boolean(),
});

// ============================================================================
// Router
// ============================================================================

export const summarizationRouter = createTRPCRouter({
  /**
   * Generate a summary for an entry (`getEntrySummary`).
   *
   * @param entryId - The entry ID
   * @returns Summary text, whether it was cached, model ID, and generation time
   */
  // Rate-limited (10 burst, 1/sec): makes an outbound LLM call, potentially on
  // the server-wide API key. The native app may call it (and `isAvailable`);
  // model and prompt settings stay session-only.
  generate: expensiveScopedProtectedProcedure(OAUTH_SCOPES.READER_FULL_ACCESS)
    .meta({
      openapi: {
        method: "POST",
        path: "/summarization/generate",
        tags: ["Summarization"],
        summary: "Generate AI summary for article",
      },
    })
    .input(generateInputSchema)
    .output(generateOutputSchema)
    .mutation(({ ctx, input }) =>
      getEntrySummary(ctx.db, ctx.session.user.id, ctx.session.user, input)
    ),

  /**
   * Check if AI summarization is available.
   *
   * Returns true if any text provider has a user-configured or
   * server-configured API key.
   */
  isAvailable: scopedProtectedProcedure(OAUTH_SCOPES.READER_FULL_ACCESS)
    .meta({
      openapi: {
        method: "GET",
        path: "/summarization/available",
        tags: ["Summarization"],
        summary: "Check if AI summarization is available",
      },
    })
    .input(z.void())
    .output(z.object({ available: z.boolean() }))
    .query(async ({ ctx }) => {
      const keys = await getUserKeyAvailability(ctx.session.user.id);
      return {
        available: await isSummarizationAvailable(keys, ctx.session.user.summarizationModel),
      };
    }),

  /**
   * List available models for summarization across all configured providers.
   *
   * Uses the user's API keys where configured, otherwise falls back to the
   * server keys. Providers with no key are skipped; returns an empty array if
   * none is available.
   */
  listModels: protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/summarization/models",
        tags: ["Summarization"],
        summary: "List available models for summarization",
      },
    })
    .input(z.void())
    .output(aiModelListSchema)
    .query(async ({ ctx }) => {
      // Fetch API keys from DB on demand (not loaded with the session user)
      const keys = await getUserApiKeys(ctx.session.user.id);
      const models = (await listAllModels(keys)).filter((model) =>
        isModelAllowed(model.id, keys, model)
      );
      return { models, defaultModelId: await getSummarizationModelId(null, keys) };
    }),

  /**
   * Get the default summarization prompt template.
   *
   * Returns the built-in prompt so the frontend can display it as a placeholder
   * when the user hasn't set a custom prompt.
   */
  defaultPrompt: protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/summarization/default-prompt",
        tags: ["Summarization"],
        summary: "Get default summarization prompt template",
      },
    })
    .input(z.void())
    .output(z.object({ prompt: z.string() }))
    .query(() => {
      return { prompt: DEFAULT_SUMMARIZATION_PROMPT };
    }),
});
