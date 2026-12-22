import { buzz } from "./buzz.js";
import { atLevel, bandLimited, faded, fromPcm, joined, limited, loudness, noise, samplesIn, toPcm } from "./dsp.js";

/** The band of the radio: what lies outside is cut off. */
const LOW_HZ = 220;
const HIGH_HZ = 4_300;
/** How hard the voice is pushed into soft clipping. Higher sounds more worn. */
const DRIVE = 6;
/** Loudness steps left on each side of zero. 32 would be 6 bit sound, fewer is grittier. */
const CRUSH_STEPS = 20;
/** Each sample kept is repeated this often, 2 halving the sample rate of the voice. */
const CRUSH_HOLD = 2;

/**
 * The level the voice is sent at, in dB below full scale. The speech service delivers about -20, and
 * the robot plays announcements at its full media volume, so this is set by ear. 6 less is half.
 * It was -23, which was too quiet to hear well. Peaks that get near full scale are bent by the limiter.
 */
const VOICE_DB = -15;
const HISS_DB = -54;
const KEY_UP_MS = 45;
const KEY_UP_DB = -33;
const GAP_MS = 70;
const SQUELCH_MS = 120;
const SQUELCH_DB = -30;

/** Fewer loudness steps and fewer samples, for a digital grit. Takes samples between -1 and 1. */
export function crushed(samples: Float64Array): Float64Array {
  return samples.map((_, index) => Math.round(samples[index - (index % CRUSH_HOLD)]! * CRUSH_STEPS) / CRUSH_STEPS);
}

/** A voice as heard over a worn radio, at the loudness it came in with. */
export function overRadio(voice: Float64Array): Float64Array {
  const narrow = bandLimited(voice, LOW_HZ, HIGH_HZ);
  const peak = narrow.reduce((highest, sample) => Math.max(highest, Math.abs(sample)), 0) || 1;
  const driven = narrow.map((sample) => Math.tanh((DRIVE * sample) / peak));
  // Filtered again: crushing puts sound back outside the band.
  const worn = bandLimited(crushed(driven), LOW_HZ, HIGH_HZ);
  const level = 20 * Math.log10(loudness(voice) || 1);
  return atLevel(worn, level);
}

const staticNoise = (milliseconds: number, level: number, seed: number) =>
  atLevel(bandLimited(noise(samplesIn(milliseconds), seed), LOW_HZ, HIGH_HZ), level);

/** The burst of a radio that stops transmitting, dying away. */
function squelch(): Float64Array {
  const burst = staticNoise(SQUELCH_MS, SQUELCH_DB, 3);
  return faded(burst.map((sample, index) => sample * (1 - index / burst.length)));
}

function withHiss(transmission: Float64Array): Float64Array {
  const hiss = atLevel(bandLimited(noise(transmission.length, 1), LOW_HZ, HIGH_HZ), HISS_DB);
  return transmission.map((sample, index) => sample + hiss[index]!);
}

/** The same sound at another amplitude: 50 percent is 6 dB less. Above 100, peaks are bent to stay within full scale. */
export function atVolume(pcm: Buffer, percent: number): Buffer {
  const scaled = fromPcm(pcm).map((sample) => (sample * percent) / 100);
  return toPcm(percent > 100 ? limited(scaled) : scaled);
}

/**
 * Puts a spoken sentence on air: the chime that was chosen (or the old buzz before an important one and a click of the key before any
 * other), hiss underneath and the squelch at the end. Takes and returns 16 kHz, 16 bit, mono PCM.
 */
export function onAir(speech: Buffer, isImportant: boolean, chime?: { samples: Float64Array; pauseMs: number } | "none"): Buffer {
  const legacy = isImportant ? buzz() : faded(staticNoise(KEY_UP_MS, KEY_UP_DB, 2));
  const opening = chime === "none" ? new Float64Array(0) : chime ? chime.samples : legacy;
  const gap = new Float64Array(samplesIn(GAP_MS));
  const afterOpening = chime && chime !== "none" ? new Float64Array(samplesIn(chime.pauseMs)) : gap;
  const voice = atLevel(overRadio(fromPcm(speech)), VOICE_DB);
  return toPcm(limited(withHiss(joined(opening, afterOpening, voice, gap, squelch()))));
}
