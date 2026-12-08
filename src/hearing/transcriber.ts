/** Turns 16 bit mono PCM at 16 kHz into text, empty when nothing was said. */
export type Transcriber = (pcm: Buffer) => Promise<string>;

/** Longer than this and the transcript is no longer live. */
const TIMEOUT_MS = 20_000;

/** The /transcribe route of voice/speak.py. */
export function httpTranscriber(baseUrl: string): Transcriber {
  const url = new URL("/transcribe", baseUrl);
  return async (pcm) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "audio/L16" },
      body: new Uint8Array(pcm),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The voice service answered ${response.status}`);
    return ((await response.json()) as { text: string }).text.trim();
  };
}
