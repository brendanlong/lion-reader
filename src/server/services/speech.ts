/**
 * Cloud voices: server-side text-to-speech through the providers in
 * {@link SPEECH_PROVIDER_ADAPTERS}. Keys stay on the server, so the browser
 * gets audio from our API rather than calling a provider itself.
 */

import { formatModelRef, normalizeModelRef, parseModelRef } from "@/lib/ai/model-ref";
import {
  aiProviderName,
  aiProviderNames,
  AI_PROVIDER_INFO,
  isSpeechProvider,
  SPEECH_PROVIDERS,
  USER_KEY_PROVIDERS,
  type SpeechProvider,
} from "@/lib/ai/providers";
import { z } from "zod";
import {
  DEFAULT_CLOUD_VOICE_MODELS,
  DEFAULT_CLOUD_VOICES,
  MAX_CLOUD_SPEECH_CHARS,
  MAX_CLOUD_SPEECH_PAUSE_SECONDS,
} from "@/lib/narration/constants";
import { jittered } from "@/lib/jitter";
import type { PlanLimits } from "@/lib/plans";
import { logger } from "@/lib/logger";
import {
  chargeServerKeyUse,
  planAllowsOnServerKey,
  planIncludesFeature,
  getProviderApiKey,
  isModelAllowed,
  isOnUserKey,
  UnreadableApiKeyError,
  type AiProviderKeys,
} from "@/server/services/ai-providers";
import { UNREADABLE_API_KEY } from "@/server/services/unreadable-api-key";
import { encodeSpeech, type PcmStream } from "@/server/services/speech-encoding";
import { setTimeout } from "node:timers/promises";
import {
  classifyProviderError,
  ProviderBusyError,
  ProviderRejectedError,
} from "@/server/services/provider-errors";
import {
  deepInfraSpeech,
  listDeepInfraSpeechModels,
  type DeepInfraSpeechModel,
} from "@/server/services/deepinfra";
import {
  breezeBlueSpeech,
  findBreezeBlueVoice,
  getBreezeBlueCatalog,
  type BreezeBlueCatalog,
} from "@/server/services/breezeblue";
import { checkRateLimit } from "@/server/rate-limit";
import { getAppErrorCode, getRetryAfterSeconds } from "@/server/errors";
import {
  listOpenRouterModels,
  openRouterSpeech,
  pricePerMillionUnits,
  type OpenRouterModel,
} from "@/server/services/openrouter";
import { listTogetherSpeechModels, togetherSpeech } from "@/server/services/together";
import {
  listSelfHostedVoices,
  SELFHOSTED_KOKORO_MODEL,
  selfHostedSpeech,
} from "@/server/services/selfhosted";
import { failoverModels, modelsWithFailover } from "@/server/services/model-failover";

export interface SpeechVoice {
  /** What the provider calls the voice; what's stored and sent. */
  id: string;
  /** What the user sees: the id, for providers that don't name voices. */
  name: string;
}

export interface SpeechModel {
  /** `provider:model` ref. */
  id: string;
  displayName: string;
  provider: SpeechProvider;
  voices: SpeechVoice[];
  /** USD per million input characters. */
  pricePerMillionCharacters?: number;
}

/** How soon a chunk is needed, for a provider that queues requests by priority. */
export interface SpeechUrgency {
  /** The listener is waiting for it, rather than it being fetched ahead. */
  waiting: boolean;
  planPriority: PlanLimits["speechPriority"];
}

/**
 * A cloud voice provider's catalog and synthesis. A provider is also an
 * `AiProvider` (`@/lib/ai/providers`), which is where its name and key live.
 */
interface SpeechProviderAdapter {
  /** The provider's speech models, as `apiKey` (this provider's) sees them. */
  listModels(apiKey: string): Promise<SpeechModel[]>;
  /**
   * For a provider that lists only some of its voices: `voice` as `apiKey`
   * sees it, or null if it has none such (see {@link keepPickedVoice}).
   */
  findVoice?(apiKey: string, voice: string): Promise<SpeechVoice | null>;
  /**
   * `text` spoken by `voice` of `model` (provider-native ids), as PCM streamed
   * as it's generated. Rejects when the provider refuses.
   */
  speak(
    apiKey: string,
    model: string,
    voice: string,
    text: string,
    signal: AbortSignal,
    urgency: SpeechUrgency
  ): Promise<PcmStream>;
}

const SPEECH_PROVIDER_ADAPTERS: Record<SpeechProvider, SpeechProviderAdapter> = {
  deepinfra: {
    listModels: async () => toDeepInfraSpeechModels(await listDeepInfraSpeechModels()),
    speak: deepInfraSpeech,
  },
  openrouter: {
    listModels: async () => toSpeechModels(await listOpenRouterModels("speech")),
    speak: openRouterSpeech,
  },
  breezeblue: {
    listModels: async (apiKey) => toBreezeBlueSpeechModels(await getBreezeBlueCatalog(apiKey)),
    findVoice: findBreezeBlueVoice,
    speak: breezeBlueSpeech,
  },
  together: {
    listModels: async (apiKey) =>
      (await listTogetherSpeechModels(apiKey)).map((model) => ({
        id: formatModelRef("together", model.id),
        displayName: model.name,
        provider: "together",
        voices: voicesNamedById(model.voices),
        pricePerMillionCharacters: model.pricePerMillionCharacters,
      })),
    speak: togetherSpeech,
  },
  selfhosted: {
    listModels: async (apiKey) => [
      {
        id: formatModelRef("selfhosted", SELFHOSTED_KOKORO_MODEL),
        displayName: "hexgrad: Kokoro 82M",
        provider: "selfhosted",
        voices: voicesNamedById(await listSelfHostedVoices(apiKey)),
        // Nothing per character, so no price cap hides it.
        pricePerMillionCharacters: 0,
      },
    ],
    speak: selfHostedSpeech,
  },
};

function voicesNamedById(ids: string[]): SpeechVoice[] {
  return ids.map((id) => ({ id, name: id }));
}

export interface SpeechCatalog {
  /** Models with at least one voice that the user can pick. */
  models: SpeechModel[];
  /** Providers with a key whose catalog couldn't be fetched just now, and why. */
  unavailable: { provider: SpeechProvider; error: unknown }[];
  /**
   * The picked voice is missing from its model's voices only because it
   * couldn't be checked just now (a failed or rate-limited lookup, or the
   * model's own host is down), not because the provider has no such voice.
   */
  pickedVoiceUnchecked?: boolean;
}

/** The model and voice a user picked (null: the defaults). */
export interface SpeechChoice {
  model: string | null;
  voice: string | null;
  userId: string;
}

/**
 * The models with voices the user can pick: those allowed on the key they'd
 * run on (see `isModelAllowed`), by a plan that includes cloud voices there.
 */
export function pickableSpeechModels(
  models: SpeechModel[],
  keys: AiProviderKeys | undefined
): SpeechModel[] {
  return models.filter(
    (model) =>
      model.voices.length > 0 &&
      planIncludesFeature(keys, model.provider, "speechCharacters") &&
      isModelAllowed(model.id, keys, { pricePerMillionCharacters: model.pricePerMillionCharacters })
  );
}

/**
 * Speech models the user can pick, across the providers that have a key. A
 * provider whose catalog can't be fetched is logged and left out, so the
 * others still show up, but its models with other hosts are stood in for
 * ({@link failoverStandIns}). Given the user's pick, its voice is kept among
 * its model's voices while the provider has it ({@link keepPickedVoice}).
 */
export async function listSpeechModels(
  keys: AiProviderKeys,
  picked?: SpeechChoice
): Promise<SpeechCatalog> {
  const unavailable: SpeechCatalog["unavailable"] = [];
  const lists = await Promise.all(
    SPEECH_PROVIDERS.flatMap((provider) => {
      const apiKey = getProviderApiKey(provider, keys);
      return apiKey ? [{ provider, apiKey }] : [];
    }).map(async ({ provider, apiKey }) => {
      try {
        return await SPEECH_PROVIDER_ADAPTERS[provider].listModels(apiKey);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof ProviderRejectedError) {
          logger.warn("Speech provider refused to list models", { provider, error: message });
        } else {
          logger.error("Failed to list speech models", { provider, error: message });
        }
        unavailable.push({ provider, error });
        return [];
      }
    })
  );
  const standIns = (
    await Promise.all(
      unavailable
        .filter(({ provider }) => !isOnUserKey(provider, keys))
        .map(({ provider }) => failoverStandIns(provider, keys))
    )
  ).flat();
  const models = pickableSpeechModels([...lists.flat(), ...standIns], keys).sort(byDisplayName);
  const standInIds = new Set(standIns.map((model) => model.id));
  const kept = picked?.voice ? await keepPickedVoice(models, keys, picked, standInIds) : "listed";
  return { models, unavailable, ...(kept === "unchecked" ? { pickedVoiceUnchecked: true } : {}) };
}

/** How long a picked voice's lookup is trusted, found or not. */
const KEPT_VOICE_TTL_MS = 5 * 60 * 1000;
/**
 * How long a lookup that failed is, before asking again.
 * @testonly
 */
export const KEPT_VOICE_FAILURE_TTL_MS = 30 * 1000;
const MAX_KEPT_VOICES = 1000;

/**
 * Each user's latest lookup per provider key: one entry per user, so a user
 * changing voices only ever replaces their own, and nobody can push the
 * others' out faster than by being that many users.
 */
const keptVoices = new Map<
  string,
  {
    voice: string;
    expiresAt: number;
    /** The voice; null if the key has none such; "unchecked" if it couldn't be asked. */
    found: Promise<SpeechVoice | null | "unchecked">;
  }
>();

/**
 * Adds the picked voice to its model's voices when the provider no longer
 * offers it (BreezeBlue lists the key's own and the day's trending voices;
 * a voice picked from trending would otherwise silently change). Only for the
 * model the request would run on, which is only listed if it's allowed on the
 * key it would bill: so a lookup is never made for a model the user can't
 * use. Lookups are cached per user and rate-limited, since on the server's
 * key they're made with the operator's account. A voice the key doesn't have
 * is left out (the request falls back to the model's default voice); one that
 * couldn't be checked, or whose model is a stand-in for a host that's down
 * ({@link failoverStandIns}), is left out too, but reported "unchecked", so
 * speech can refuse for now rather than say it in the wrong voice.
 */
async function keepPickedVoice(
  models: SpeechModel[],
  keys: AiProviderKeys | undefined,
  { model: pickedModel, voice, userId }: SpeechChoice,
  standInIds: ReadonlySet<string>
): Promise<"listed" | "kept" | "missing" | "unchecked"> {
  if (!voice) return "listed";
  const id = targetSpeechModelId(models, keys, pickedModel);
  // The voice was picked for a model this request won't run on.
  if (pickedModel && id !== normalizeModelRef(pickedModel)) return "listed";
  const index = models.findIndex((candidate) => candidate.id === id);
  const model = models[index];
  const findVoice = model && SPEECH_PROVIDER_ADAPTERS[model.provider].findVoice;
  if (!model || hasVoice(model, voice)) return "listed";
  // Its own host, which would know the voice, can't be asked.
  if (standInIds.has(model.id)) return "unchecked";
  const apiKey = getProviderApiKey(model.provider, keys);
  if (!findVoice || !apiKey) return "missing";

  const slot = JSON.stringify([userId, model.provider, apiKey]);
  const now = Date.now();
  let entry = keptVoices.get(slot);
  if (!entry || entry.voice !== voice || now >= entry.expiresAt) {
    // In the map before anything is awaited, so a user's parallel requests
    // (the player's look-ahead) share one lookup and one rate-limit token.
    const lookup: NonNullable<typeof entry> = {
      voice,
      expiresAt: now + KEPT_VOICE_TTL_MS,
      found: Promise.resolve(null),
    };
    lookup.found = (async () => {
      const limit = await checkRateLimit(`user:${userId}`, "voiceLookup", {
        fallback: "memory",
      });
      if (!limit.allowed) {
        // Asked again on the next request, which pays for the limit check only.
        lookup.expiresAt = 0;
        return "unchecked";
      }
      try {
        return await findVoice(apiKey, voice);
      } catch (error) {
        logger.warn("Couldn't look up a picked speech voice", {
          provider: model.provider,
          error: error instanceof Error ? error.message : String(error),
        });
        lookup.expiresAt = Date.now() + KEPT_VOICE_FAILURE_TTL_MS;
        return "unchecked";
      }
    })();
    entry = lookup;
    keptVoices.delete(slot);
    keptVoices.set(slot, entry);
    // Oldest first, since every entry is (re)inserted when looked up.
    for (const oldest of keptVoices.keys()) {
      if (keptVoices.size <= MAX_KEPT_VOICES) break;
      keptVoices.delete(oldest);
    }
  }
  const kept = await entry.found;
  if (kept === "unchecked") return kept;
  if (!kept) return "missing";
  models[index] = { ...model, voices: [...model.voices, kept] };
  return "kept";
}

/** OpenRouter's speech models. */
export function toSpeechModels(catalog: OpenRouterModel[]): SpeechModel[] {
  return catalog.map((model): SpeechModel => ({
    id: formatModelRef("openrouter", model.id),
    displayName: model.name,
    provider: "openrouter",
    voices: voicesNamedById(model.supported_voices ?? []),
    pricePerMillionCharacters: pricePerMillionCharacters(model),
  }));
}

function byDisplayName(a: SpeechModel, b: SpeechModel): number {
  return a.displayName.localeCompare(b.displayName);
}

/** DeepInfra's speech models. */
export function toDeepInfraSpeechModels(catalog: DeepInfraSpeechModel[]): SpeechModel[] {
  return catalog.map((model): SpeechModel => ({
    id: formatModelRef("deepinfra", model.name),
    // "hexgrad/Kokoro-82M" → "hexgrad: Kokoro 82M", like OpenRouter's names.
    displayName: model.name.replace("/", ": ").replaceAll("-", " "),
    provider: "deepinfra",
    voices: voicesNamedById(model.voices),
    pricePerMillionCharacters: model.pricePerMillionCharacters,
  }));
}

/** BreezeBlue's models, each with the voices this key can pick from. */
function toBreezeBlueSpeechModels(catalog: BreezeBlueCatalog): SpeechModel[] {
  return catalog.models.map((model): SpeechModel => ({
    id: formatModelRef("breezeblue", model.id),
    displayName: model.name,
    provider: "breezeblue",
    voices: catalog.voices,
  }));
}

/**
 * Speech models are billed per input character (`pricing.prompt`), except
 * those that also bill generated audio (`pricing.completion`, e.g. Gemini TTS
 * per audio token), whose per-character cost we can't state.
 */
function pricePerMillionCharacters(model: OpenRouterModel): number | undefined {
  const completion = pricePerMillionUnits(model.pricing?.completion);
  if (completion === undefined || completion > 0) return undefined;
  return pricePerMillionUnits(model.pricing?.prompt);
}

/** The model used when the user hasn't picked one (or theirs is gone). */
export function defaultSpeechModelId(models: SpeechModel[]): string {
  const ids = new Set(models.map((model) => model.id));
  return (
    DEFAULT_CLOUD_VOICE_MODELS.find((id) => ids.has(id)) ??
    models[0]?.id ??
    DEFAULT_CLOUD_VOICE_MODELS[0]
  );
}

/**
 * The model a request for `requestedModel` (null: the default) runs on: the
 * one asked for if it's listed or on the user's own key (which is then an
 * error if the provider stopped listing it), else the default.
 */
export function targetSpeechModelId(
  models: SpeechModel[],
  keys: AiProviderKeys | undefined,
  requestedModel: string | null
): string {
  if (!requestedModel) return defaultSpeechModelId(models);
  const requested = normalizeModelRef(requestedModel);
  return isOnUserKey(parseModelRef(requested).provider, keys) ||
    models.some((candidate) => candidate.id === requested)
    ? requested
    : defaultSpeechModelId(models);
}

function hasVoice(model: SpeechModel, voice: string): boolean {
  return model.voices.some((candidate) => candidate.id === voice);
}

/** The id of the voice used when the user hasn't picked one. */
export function defaultVoiceFor(model: SpeechModel): string {
  const preferred = DEFAULT_CLOUD_VOICES[model.id];
  return preferred && hasVoice(model, preferred) ? preferred : model.voices[0].id;
}

export class SpeechRequestError extends Error {}

/** A provider refused this key or request; the message is for the user. */
export class SpeechRejectedError extends Error {}

/** A provider's catalog couldn't be fetched: likely to pass, so worth trying again. */
export class SpeechUnavailableError extends Error {}

function voicesUnavailable(provider: SpeechProvider): SpeechUnavailableError {
  return new SpeechUnavailableError(
    `Couldn't get ${aiProviderName(provider)}'s cloud voices; try again shortly`
  );
}

/** How a failed {@link streamSpeech} is answered over HTTP. */
export interface SpeechErrorAnswer {
  status: number;
  /** tRPC's name for the status, which the REST API's errors carry. */
  code: string;
  /** For showing the user. */
  message: string;
  /** With a 503 or 429, `Retry-After`: when to ask again. */
  headers: Record<string, string>;
  /** The app error code tRPC would carry, if any. */
  appErrorCode?: string;
}

function retryAfter(seconds: number): Record<string, string> {
  return { "Retry-After": String(Math.ceil(seconds)) };
}

/**
 * When to ask a busy provider again, if it didn't say.
 * @testonly
 */
export const BUSY_RETRY_AFTER_SECONDS = 5;

/**
 * The answer to a failed {@link streamSpeech}, logged. Clients act on the
 * status: a 503 is asked again after `Retry-After`, another 5xx retried as
 * trouble that may pass, and a 4xx ends narration with the message. Both
 * speech routes answer this way, so a client handles them alike.
 */
export function speechErrorAnswer(
  error: unknown,
  logContext: Record<string, unknown>
): SpeechErrorAnswer {
  const message = error instanceof Error ? error.message : String(error);
  if (getAppErrorCode(error) === "QUOTA_EXCEEDED") {
    return {
      status: 429,
      code: "TOO_MANY_REQUESTS",
      message,
      headers: retryAfter(getRetryAfterSeconds(error) ?? BUSY_RETRY_AFTER_SECONDS),
      appErrorCode: "QUOTA_EXCEEDED",
    };
  }
  if (error instanceof ProviderBusyError) {
    logger.warn("Speech provider busy", { ...logContext, error: message });
    return {
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "The cloud voice is busy; try again shortly",
      headers: retryAfter(error.retryAfterSeconds ?? BUSY_RETRY_AFTER_SECONDS),
    };
  }
  if (error instanceof SpeechUnavailableError) {
    logger.warn("Speech models unavailable", { ...logContext, error: message });
    // About as long as the failed catalog or voice lookup is remembered.
    return {
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message,
      headers: retryAfter(KEPT_VOICE_FAILURE_TTL_MS / 1000),
    };
  }
  if (error instanceof SpeechRequestError || error instanceof SpeechRejectedError) {
    logger.warn("Speech request refused", { ...logContext, error: message });
    return error instanceof SpeechRequestError
      ? { status: 400, code: "BAD_REQUEST", message, headers: {} }
      : { status: 422, code: "UNPROCESSABLE_CONTENT", message, headers: {} };
  }
  logger.error("Speech synthesis failed", { ...logContext, error: message });
  return {
    status: 500,
    code: "INTERNAL_SERVER_ERROR",
    message: "Speech synthesis failed",
    headers: {},
  };
}

/**
 * What to tell the user about a provider refusing, saying whose key it was
 * and what they can do: on their own key, what the provider said (a bad key,
 * no credit); on the server's, nothing about the operator's account.
 */
function speechRejection(
  provider: SpeechProvider,
  error: ProviderRejectedError,
  onUserKey: boolean
): SpeechRejectedError {
  const name = aiProviderName(provider);
  if (!onUserKey) {
    const ownKey = AI_PROVIDER_INFO[provider].userKey
      ? `, or add your own ${name} API key in Settings`
      : "";
    return new SpeechRejectedError(
      error.refusedKey
        ? `This server's ${name} API key was refused, so its voices can't be used. Pick another cloud voice${ownKey}.`
        : `${name} refused the request. Try another cloud voice in Settings.`
    );
  }
  const said = error.detail ? `: ${error.detail}` : "";
  return new SpeechRejectedError(
    error.refusedKey
      ? `${name} refused your API key${said}. Check your ${name} account, or change the key in Settings.`
      : `${name} refused the request${said}`
  );
}

/**
 * The model and voice to synthesize with: the model by
 * {@link targetSpeechModelId}, refused for now if the user's own key for it
 * can't be read, or if it isn't listed because its provider's catalog
 * couldn't be fetched.
 */
export function resolveSpeechModel(
  { models, unavailable }: Pick<SpeechCatalog, "models" | "unavailable">,
  keys: AiProviderKeys,
  requestedModel: string | null,
  requestedVoice: string | null
): { model: SpeechModel; voice: string } {
  const requestedProvider = requestedModel ? parseModelRef(requestedModel).provider : null;
  if (requestedProvider && keys[requestedProvider] === UNREADABLE_API_KEY) {
    throw new SpeechRejectedError(new UnreadableApiKeyError(requestedProvider).message);
  }
  const requestedListed =
    requestedModel !== null &&
    models.some((candidate) => candidate.id === normalizeModelRef(requestedModel));
  const failed =
    (requestedListed
      ? undefined
      : unavailable.find(({ provider }) => provider === requestedProvider)) ??
    (models.length === 0 ? unavailable[0] : undefined);
  if (failed) {
    if (failed.error instanceof ProviderRejectedError) {
      throw speechRejection(failed.provider, failed.error, isOnUserKey(failed.provider, keys));
    }
    throw voicesUnavailable(failed.provider);
  }
  if (models.length === 0) {
    throw new SpeechRequestError(
      `Cloud voices require an API key from ${aiProviderNames(
        USER_KEY_PROVIDERS.filter(isSpeechProvider)
      )}`
    );
  }
  const modelId = targetSpeechModelId(models, keys, requestedModel);
  const model = models.find((candidate) => candidate.id === modelId);
  if (!model) {
    throw new SpeechRequestError(`Speech model not available: ${modelId}`);
  }
  // A stored voice the model no longer lists falls back to the default, the
  // same voice the settings page shows as selected.
  const voice =
    requestedVoice && hasVoice(model, requestedVoice) ? requestedVoice : defaultVoiceFor(model);
  return { model, voice };
}

/**
 * A `POST /api/v1/narration/speech` body, {@link streamSpeech}'s request:
 * here rather than in the route so the OpenAPI document describes it too.
 */
export const speechRequestSchema = z.object({
  /** `provider:model` ref; null means the default model. */
  model: z.string().max(200).nullable(),
  /** Null means the model's default voice. */
  voice: z.string().max(200).nullable(),
  text: z.string().min(1).max(MAX_CLOUD_SPEECH_CHARS),
  /** Silence after the speech, so chunks played back to back pause like sentences do. */
  pauseSeconds: z.number().min(0).max(MAX_CLOUD_SPEECH_PAUSE_SECONDS).default(0),
  /**
   * The listener is waiting for this chunk (playback is there), so it goes
   * ahead of chunks fetched in advance. Taken on trust: a client that always
   * says so only moves its own user's chunks ahead, within our rate limit.
   */
  waiting: z.boolean().default(false),
});

/** Longest a chunk may take in all, every host and busy retry included. */
const SPEECH_TIMEOUT_MS = 120_000;

/**
 * Longest one host gets to start answering with audio, after which it counts
 * as busy and the next host is asked. A healthy host starts within seconds
 * (the self-hosted server sheds a request it can't start within a second), so
 * one this slow has hung and would otherwise use up all of
 * {@link SPEECH_TIMEOUT_MS}.
 * @testonly
 */
export const FIRST_AUDIO_TIMEOUT_MS = 15_000;

/** A model and voice to say a chunk in, and the key that pays for it. */
interface SpeechCandidate {
  model: SpeechModel;
  voice: string;
  apiKey: string;
  /** The key is the user's own, so the call doesn't count against their plan. */
  onUserKey: boolean;
}

/**
 * The other hosts of model `id` ({@link failoverModels}), in order, as each
 * host's catalog lists it, on the server's keys, where the user's plan lets
 * that host run on them. A user's own key is only used the way they picked,
 * but the server's back them up. A host whose catalog can't be fetched is
 * passed over.
 */
async function failoverHosts(
  id: string,
  keys: AiProviderKeys | undefined
): Promise<{ model: SpeechModel; apiKey: string }[]> {
  const hosts = await Promise.all(
    failoverModels(id).map(async (hostId) => {
      const { provider } = parseModelRef(hostId);
      const apiKey = getProviderApiKey(provider);
      if (!apiKey || !isSpeechProvider(provider)) return [];
      if (!planAllowsOnServerKey(keys, hostId)) return [];
      const models = await SPEECH_PROVIDER_ADAPTERS[provider].listModels(apiKey).catch(() => []);
      const model = models.find((candidate) => candidate.id === hostId);
      return model ? [{ model, apiKey }] : [];
    })
  );
  return hosts.flat();
}

/** Where to say a chunk when `first` fails: its {@link failoverHosts} with the same voice. */
async function failoverCandidates(
  first: SpeechModel,
  voice: string,
  keys: AiProviderKeys
): Promise<SpeechCandidate[]> {
  return (await failoverHosts(first.id, keys))
    .filter(({ model }) => hasVoice(model, voice))
    .map(({ model, apiKey }) => ({ model, voice, apiKey, onUserKey: false }));
}

/**
 * `provider`'s models that have other hosts, for while its catalog can't be
 * fetched on the server's key: each listed under its own id, so the user's
 * pick holds, with the voices its {@link failoverHosts} have. A picked voice
 * none of them has is refused for now rather than said in another
 * ({@link keepPickedVoice}). Speech for one goes straight to those hosts
 * ({@link streamSpeech}).
 */
async function failoverStandIns(
  provider: SpeechProvider,
  keys: AiProviderKeys
): Promise<SpeechModel[]> {
  const standIns = await Promise.all(
    modelsWithFailover(provider).map(async (id): Promise<SpeechModel[]> => {
      const hosts = await failoverHosts(id, keys);
      if (hosts.length === 0) return [];
      const voices = new Map(
        hosts.flatMap(({ model }) => model.voices).map((voice) => [voice.id, voice])
      );
      return [
        { id, displayName: hosts[0].model.displayName, provider, voices: [...voices.values()] },
      ];
    })
  );
  return standIns.flat();
}

/**
 * `candidate` speaking `text`, once its first audio bytes are in (when every
 * adapter's `speak` answers, through `pcmOrWav`). A host with none after
 * {@link FIRST_AUDIO_TIMEOUT_MS} is busy; once audio has started, only
 * `signal` stops it.
 */
async function speakBeforeDeadline(
  { model, voice, apiKey }: SpeechCandidate,
  text: string,
  signal: AbortSignal,
  urgency: SpeechUrgency
): Promise<PcmStream> {
  const deadline = new AbortController();
  const timer = globalThis.setTimeout(() => deadline.abort(), FIRST_AUDIO_TIMEOUT_MS);
  try {
    return await SPEECH_PROVIDER_ADAPTERS[model.provider].speak(
      apiKey,
      parseModelRef(model.id).model,
      voice,
      text,
      AbortSignal.any([signal, deadline.signal]),
      urgency
    );
  } catch (error) {
    if (deadline.signal.aborted && !signal.aborted) {
      throw new ProviderBusyError(
        `${aiProviderName(model.provider)} sent no audio within ${FIRST_AUDIO_TIMEOUT_MS / 1000} s`,
        null
      );
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/**
 * Asks `primary`, then each of `failovers` (only fetched once `primary` has
 * failed, so a request that needs none doesn't wait on their catalogs), to
 * speak `text`, the first to start answering. Each call is a round for
 * {@link speakWhenFree} to repeat while hosts are busy; a host that fails
 * any other way (a key out of credit too) is left out of later rounds. A
 * round in which any host was busy throws the first busy error, to be waited
 * out; one where every host failed otherwise throws the first host's error,
 * so a refusal of the user's own key is theirs to act on.
 */
function firstFreeSpeaker(
  primary: SpeechCandidate | null,
  failovers: () => Promise<SpeechCandidate[]>,
  text: string,
  signal: AbortSignal,
  urgency: SpeechUrgency,
  chargeServerKey: () => Promise<void>
): () => Promise<PcmStream> {
  const failed = new Map<SpeechCandidate, unknown>();
  async function* candidates(): AsyncGenerator<SpeechCandidate> {
    if (primary) yield primary;
    yield* await failovers();
  }
  return async () => {
    let first: { candidate: SpeechCandidate; error: unknown } | null = null;
    let busy: unknown = null;
    for await (const candidate of candidates()) {
      const isFirst = first === null;
      if (failed.has(candidate)) {
        first ??= { candidate, error: failed.get(candidate) };
        continue;
      }
      signal.throwIfAborted();
      // Out of quota, the user's own key's failure is what they hear.
      if (!candidate.onUserKey && !isFirst) {
        try {
          await chargeServerKey();
        } catch {
          break;
        }
      }
      try {
        const pcm = await speakBeforeDeadline(candidate, text, signal, urgency);
        if (first) {
          logger.info("Speech failed over", {
            model: first.candidate.model.id,
            failoverModel: candidate.model.id,
            error: first.error instanceof Error ? first.error.message : String(first.error),
          });
        }
        return pcm;
      } catch (error) {
        signal.throwIfAborted();
        first ??= { candidate, error };
        if (classifyProviderError(error) === "busy") {
          busy ??= error;
        } else {
          failed.set(candidate, error);
          if (!isFirst) {
            logger.warn("Speech failover model failed", {
              model: candidate.model.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
    throw busy ?? first?.error;
  };
}

/**
 * `text` spoken as AAC in fragmented MP4 (see `speech-encoding.ts`), streamed
 * as the provider generates it, ending in `pauseSeconds` of silence. A null model
 * or voice means the default. Rejects models the user can't pick in settings,
 * so this can't be used to run arbitrary (or arbitrarily expensive) models.
 * Aborting `signal` (the client went away) stops the provider's request. A
 * provider that fails is passed over for another host of the same model and
 * voice at once ({@link failoverCandidates}, {@link firstFreeSpeaker}).
 */
export async function streamSpeech(
  keys: AiProviderKeys,
  options: SpeechChoice & {
    text: string;
    pauseSeconds?: number;
    /** See {@link speechRequestSchema}. */
    waiting?: boolean;
    /** Refuse rather than fall back to the default model or voice. */
    exact?: boolean;
  },
  signal?: AbortSignal
): Promise<ReadableStream<Uint8Array>> {
  const catalog = await listSpeechModels(keys, options);
  const { model, voice } = resolveSpeechModel(catalog, keys, options.model, options.voice);
  // Saying it in the default voice instead would be cached as the picked one's.
  if (catalog.pickedVoiceUnchecked && voice !== options.voice) {
    throw new SpeechUnavailableError(
      `Couldn't check the voice with ${aiProviderName(model.provider)}; try again shortly`
    );
  }
  if (
    options.exact &&
    (model.id !== normalizeModelRef(options.model ?? "") || voice !== options.voice)
  ) {
    throw new SpeechRequestError(`${options.model} voice ${options.voice} isn't available`);
  }
  // A host whose catalog couldn't be fetched isn't asked; its model is a
  // stand-in, said by the others.
  const hostDown = catalog.unavailable.some(({ provider }) => provider === model.provider);
  let primary: SpeechCandidate | null = null;
  if (!hostDown) {
    const apiKey = getProviderApiKey(model.provider, keys);
    if (!apiKey) {
      throw new SpeechRequestError(`Speech model not available: ${model.id}`);
    }
    primary = { model, voice, apiKey, onUserKey: isOnUserKey(model.provider, keys) };
  }
  let failovers: Promise<SpeechCandidate[]> | null = null;
  const getFailovers = () => (failovers ??= failoverCandidates(model, voice, keys));
  const first = primary ?? (await getFailovers())[0];
  if (!first) throw voicesUnavailable(model.provider);
  // Counted once per request, before the first call on the server's keys
  // (up front, or when the user's own key fails over to them), however many
  // times a busy provider is asked again.
  let charge: Promise<void> | null = null;
  const chargeServerKey = () =>
    (charge ??= chargeServerKeyUse(keys, "speechCharacters", options.text.length));
  if (!first.onUserKey) await chargeServerKey();
  const urgency: SpeechUrgency = {
    waiting: options.waiting ?? false,
    // The operator's own calls: the demo's recordings, made while a visitor listens.
    planPriority: keys.plan?.limits.speechPriority ?? "high",
  };
  const timeout = AbortSignal.timeout(SPEECH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let pcm: PcmStream;
  try {
    pcm = await speakWhenFree(
      firstFreeSpeaker(primary, getFailovers, options.text, combined, urgency, chargeServerKey),
      combined
    );
  } catch (error) {
    if (error instanceof ProviderRejectedError) {
      logger.warn("Speech provider refused", { model: first.model.id, error: error.message });
      // Nothing the user can do about a fallback's key, so it's the outage
      // they're told of, which passes.
      if (hostDown) throw voicesUnavailable(model.provider);
      throw speechRejection(first.model.provider, error, first.onUserKey);
    }
    // A provider that couldn't be reached is busy too: the client is told to
    // come back later, as for a 503.
    if (!(error instanceof ProviderBusyError) && classifyProviderError(error) === "busy") {
      throw new ProviderBusyError(error instanceof Error ? error.message : String(error), null);
    }
    throw error;
  }
  return encodeSpeech(pcm, { pauseSeconds: options.pauseSeconds });
}

/** How long a busy provider is waited for before the client is told to come back later. */
const BUSY_RETRY_MS = 15_000;
export const BUSY_FIRST_WAIT_MS = 500;
const BUSY_MAX_WAIT_MS = 5_000;

/**
 * `speak`, asked again while the provider is busy ({@link classifyProviderError}:
 * a plan's concurrency limit, say, which several listeners on the server's key
 * can hit together, or an overloaded, unreachable or silent provider), waiting
 * as long as it asks, within reason. Past {@link BUSY_RETRY_MS} of waits the
 * last busy error is thrown, for the client to retry later. Only the waits
 * count: a round that took {@link FIRST_AUDIO_TIMEOUT_MS} on a silent host
 * would otherwise leave none for the others.
 */
export async function speakWhenFree<T>(
  speak: () => Promise<T>,
  signal: AbortSignal,
  budgetMs = BUSY_RETRY_MS,
  sleep: (ms: number, signal: AbortSignal) => Promise<unknown> = (ms, abort) =>
    setTimeout(ms, undefined, { signal: abort })
): Promise<T> {
  let waited = 0;
  let wait = BUSY_FIRST_WAIT_MS;
  for (;;) {
    try {
      return await speak();
    } catch (error) {
      if (classifyProviderError(error) !== "busy") throw error;
      const askedSeconds = error instanceof ProviderBusyError ? error.retryAfterSeconds : null;
      const asked = askedSeconds === null ? wait : askedSeconds * 1000;
      const delay = jittered(Math.min(Math.max(asked, BUSY_FIRST_WAIT_MS), BUSY_MAX_WAIT_MS));
      if (waited + delay > budgetMs) throw error;
      await sleep(delay, signal);
      waited += delay;
      wait = Math.min(wait * 2, BUSY_MAX_WAIT_MS);
    }
  }
}
