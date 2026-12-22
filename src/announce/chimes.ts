import { CHIME_SAMPLES } from "./chimeSamples.js";
import { atLevel, fromDecibels, limited, RATE } from "./dsp.js";

/** The chime played before an announcement of each kind (decision 0029). */
/** Notice is the warning that somebody is about to enter the key of an emergency, emergency is the emergency itself. */
export const CHIME_SLOTS = ["normal", "critical", "notice", "emergency"] as const;
export type ChimeSlot = (typeof CHIME_SLOTS)[number];

export interface ChimeInfo {
  id: string;
  label: string;
  group: "campus" | "ctos" | "none";
}

/** The sound that opened announcements until now: a rasp for the important ones, a click for the others. */
export const LEGACY_CHIME = "ctos";
export const NO_CHIME = "none";

/** The chimes of the SmartCampus announcements, then the old sound of ctOS, then none at all. */
export const CHIMES: readonly ChimeInfo[] = [
  { id: "campus-info", label: "Campus information", group: "campus" },
  { id: "campus-warning", label: "Campus warning", group: "campus" },
  { id: "campus-warning-aux", label: "Campus warning, answer", group: "campus" },
  { id: "campus-critical", label: "Campus critical", group: "campus" },
  { id: "campus-manual-override", label: "Campus manual override", group: "campus" },
  { id: LEGACY_CHIME, label: "ctOS rasp and click", group: "ctos" },
  { id: NO_CHIME, label: "No chime", group: "none" },
];

export const isChime = (id: string): boolean => CHIMES.some((chime) => chime.id === id);

/**
 * How loud a chime is, as average level in dB below full scale. The voice is at -15. A chime has to be heard
 * first, so it is 2 dB above the voice (the first version of the campus chimes was far below it and was missed).
 */
const CHIME_DB = -13;
/** Silence between the end of the chime and the voice, shorter for what is more urgent. */
const PAUSE_MS: Record<string, number> = { "campus-info": 350, "campus-warning": 250, "campus-warning-aux": 250, "campus-critical": 150, "campus-manual-override": 200 };
const STORED_RATE = 22_050;
const WAV_HEADER_BYTES = 44;
const rendered = new Map<string, Float64Array>();

/** The chime at the rate of the link (16 kHz), levelled, or null for the old sound and for no chime. */
export function chimeSound(id: string): { samples: Float64Array; pauseMs: number } | null {
  const stored = CHIME_SAMPLES[id];
  if (!stored) return null;
  let samples = rendered.get(id);
  if (!samples) {
    const wav = Buffer.from(stored, "base64");
    const input = Float64Array.from({ length: (wav.length - WAV_HEADER_BYTES) / 2 }, (_, index) => wav.readInt16LE(WAV_HEADER_BYTES + index * 2) / 32768);
    const length = Math.floor((input.length * RATE) / STORED_RATE);
    const resampled = Float64Array.from({ length }, (_, index) => {
      const position = (index * STORED_RATE) / RATE;
      const first = Math.floor(position);
      const fraction = position - first;
      return input[first]! * (1 - fraction) + (input[Math.min(first + 1, input.length - 1)] ?? 0) * fraction;
    });
    samples = limited(atLevel(resampled, CHIME_DB));
    rendered.set(id, samples);
  }
  return { samples, pauseMs: PAUSE_MS[id] ?? 250 };
}

/** The level a chime is set to, for tests. */
export const CHIME_LEVEL = fromDecibels(CHIME_DB);
