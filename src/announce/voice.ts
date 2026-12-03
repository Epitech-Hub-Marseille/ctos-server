/** Longer than a long sentence takes without a graphics card. */
const TIMEOUT_MS = 20_000;

/** Turns a sentence into 16 kHz, 16 bit, mono PCM. */
export type Voice = (sentence: string) => Promise<Buffer>;

/** The speech service of voice/speak.py. */
export function httpVoice(baseUrl: string): Voice {
  const url = new URL("/speak", baseUrl);
  return async (sentence) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: sentence }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The speech service answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
}
