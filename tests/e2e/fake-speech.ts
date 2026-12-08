/**
 * The browser's speech replaced by one that records what it was asked to say.
 */

import type { Page } from "@playwright/test";

/** Speech that `finishes` each utterance at once, or never does. */
export async function fakeSpeech(page: Page, finishes = true): Promise<void> {
  await page.addInitScript((finishes) => {
    if (!localStorage.getItem("lion-reader-narration-settings")) {
      localStorage.setItem(
        "lion-reader-narration-settings",
        JSON.stringify({ provider: "browser" })
      );
    }
    const spoken: string[] = [];
    (window as unknown as { spoken: string[] }).spoken = spoken;
    const voice = {
      default: true,
      lang: "en-US",
      localService: true,
      name: "Fake",
      voiceURI: "fake",
    };
    class Utterance extends EventTarget {
      voice = null;
      rate = 1;
      pitch = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public text: string) {
        super();
      }
    }
    const synthesis = {
      speaking: false,
      paused: false,
      pending: false,
      onvoiceschanged: null,
      getVoices: () => [voice],
      speak(utterance: Utterance) {
        spoken.push(utterance.text);
        if (finishes) setTimeout(() => utterance.onend?.(), 10);
      },
      cancel() {},
      pause() {},
      resume() {},
    };
    Object.defineProperty(window, "speechSynthesis", { value: synthesis, configurable: true });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: Utterance,
      configurable: true,
    });
  }, finishes);
}

export const spoken = (page: Page) =>
  page.evaluate(() => (window as unknown as { spoken: string[] }).spoken);
