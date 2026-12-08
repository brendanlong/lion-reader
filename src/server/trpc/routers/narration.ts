/**
 * Narration Router: the cloud voices narration can speak with.
 */

import { z } from "zod";

import { createTRPCRouter, scopedProtectedProcedure } from "../trpc";
import { aiProviderName, SPEECH_PROVIDERS } from "@/lib/ai/providers";
import { defaultSpeechModelId, defaultVoiceFor, listSpeechModels } from "@/server/services/speech";
import { getUserApiKeys } from "@/server/services/user-api-keys";
import { OAUTH_SCOPES } from "@/server/oauth/utils";

export const narrationRouter = createTRPCRouter({
  /**
   * List speech models for cloud voices, across the providers with a key (user
   * or server). Empty when there's none, which is also how the client tells
   * whether cloud voices are available. Given the model and voice the user
   * picked, that voice is listed while the provider still has it, even if the
   * provider's list of voices to offer has moved on.
   */
  listVoiceModels: scopedProtectedProcedure(OAUTH_SCOPES.READER_FULL_ACCESS)
    .meta({
      openapi: {
        method: "GET",
        path: "/narration/voice-models",
        tags: ["Narration"],
        summary: "List speech models for cloud voices",
      },
    })
    .input(
      z
        .object({
          /** `provider:model` ref of the user's pick. */
          model: z.string().max(200).optional(),
          voice: z.string().max(200).optional(),
        })
        .optional()
    )
    .output(
      z.object({
        models: z.array(
          z.object({
            id: z.string(),
            displayName: z.string(),
            provider: z.enum(SPEECH_PROVIDERS),
            providerDisplayName: z.string(),
            /** `id` is what speech requests take; `name` is for showing. */
            voices: z.array(z.object({ id: z.string(), name: z.string() })),
            defaultVoice: z.string(),
            pricePerMillionCharacters: z.number().optional(),
          })
        ),
        defaultModelId: z.string(),
      })
    )
    .query(async ({ ctx, input }) => {
      const keys = await getUserApiKeys(ctx.session.user.id);
      const { models: speechModels } = await listSpeechModels(keys, {
        model: input?.model ?? null,
        voice: input?.voice ?? null,
        userId: ctx.session.user.id,
      });
      const models = speechModels.map((model) => ({
        ...model,
        providerDisplayName: aiProviderName(model.provider),
        defaultVoice: defaultVoiceFor(model),
      }));
      return { models, defaultModelId: defaultSpeechModelId(speechModels) };
    }),
});
