/**
 * Shared constants for narration/TTS functionality.
 *
 * @module narration/constants
 */

/**
 * Cloud voices (server-side TTS through the speech providers in
 * `@/lib/ai/providers`). Kokoro is the default: good quality at about a cent
 * per long article.
 */
export const SELFHOSTED_KOKORO = "selfhosted:kokoro";
export const DEEPINFRA_KOKORO = "deepinfra:hexgrad/Kokoro-82M";
export const OPENROUTER_KOKORO = "openrouter:hexgrad/kokoro-82m";

/**
 * The default cloud voice model, in preference order: the first one the user
 * can use (its provider has a key): the operator's own server, then DeepInfra
 * directly, which is several times faster than OpenRouter, whose speech
 * endpoint adds seconds to every request.
 */
export const DEFAULT_CLOUD_VOICE_MODELS: string[] = [
  SELFHOSTED_KOKORO,
  DEEPINFRA_KOKORO,
  OPENROUTER_KOKORO,
];

/** The default model before the server has said which ones are available. */
export const DEFAULT_CLOUD_VOICE_MODEL = DEFAULT_CLOUD_VOICE_MODELS[0];

/**
 * Voice used when the user hasn't picked one; models not listed here use the
 * first voice they report.
 */
export const DEFAULT_CLOUD_VOICES: Record<string, string> = {
  [SELFHOSTED_KOKORO]: "af_heart",
  [DEEPINFRA_KOKORO]: "af_heart",
  [OPENROUTER_KOKORO]: "af_heart",
  "openrouter:mistralai/voxtral-mini-tts-2603": "en_paul_neutral",
  "openrouter:deepgram/aura-2": "aura-2-thalia-en",
};

/** Speech models listed first in the picker. */
export const SUGGESTED_CLOUD_VOICE_MODELS: string[] = [
  ...DEFAULT_CLOUD_VOICE_MODELS,
  "openrouter:mistralai/voxtral-mini-tts-2603",
  "openrouter:deepgram/aura-2",
  "breezeblue:breeze-tts-2",
];

/**
 * Longest text synthesized per request. Paragraphs are split into chunks of
 * at most this size so playback can start (and skip) without waiting for a
 * whole long paragraph. Also BreezeBlue's limit per request.
 */
export const MAX_CLOUD_SPEECH_CHARS = 1000;

/**
 * Cloud speech requests one listener streams at once. Enough that a provider
 * streaming slower than playback (at 2x, say) keeps up by generating several
 * chunks at once, and that requests left running after a seek don't hold up
 * the new position; but bounded, since providers limit concurrent requests per
 * key, which several listeners share on the server's.
 */
export const MAX_CLOUD_SPEECH_STREAMS = 4;

/**
 * The silence each chunk of cloud speech ends in. Models leave varying silence
 * at a clip's ends, some next to none, so the server evens each clip's out to
 * this (`ClipEdges`); without it chunks run together while the sentences
 * inside one pause. The default is what sounded best by ear for both Kokoro
 * and BreezeBlue; the settings slide from none to the max in
 * {@link CLOUD_SPEECH_PAUSE_STEP_SECONDS} steps.
 */
export const DEFAULT_CLOUD_SPEECH_PAUSE_SECONDS = 0.6;
export const MAX_CLOUD_SPEECH_PAUSE_SECONDS = 2;
export const CLOUD_SPEECH_PAUSE_STEP_SECONDS = 0.05;

/**
 * Default speech rate (1.0 = normal speed).
 */
export const DEFAULT_RATE = 1.0;

/**
 * Default speech pitch (1.0 = normal pitch).
 */
export const DEFAULT_PITCH = 1.0;

/**
 * Minimum allowed rate value.
 */
export const MIN_RATE = 0.5;

/**
 * Maximum allowed rate value.
 */
export const MAX_RATE = 2.0;

/**
 * Minimum allowed pitch value.
 */
export const MIN_PITCH = 0.5;

/**
 * Maximum allowed pitch value.
 */
export const MAX_PITCH = 2.0;

/**
 * Preview text used for voice demos.
 */
export const PREVIEW_TEXT = "This is a preview of how articles will sound with this voice.";

/**
 * Clamps a value between a minimum and maximum.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
