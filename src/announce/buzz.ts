import { atLevel, faded, joined, fromDecibels, RATE, samplesIn } from "./dsp.js";

/** Distance between the partials. They sit halfway between its multiples, which gives the hollow rasp. */
const SPACING_HZ = 98.9;
const FIRST_PARTIAL = 6;
/** Level of each partial in dB below the strongest one, from about 640 Hz upwards. The peak is near 2 kHz. */
const PARTIALS_DB = [
  -25, -19, -16, -16, -17, -18, -19, -26, -22, -26, -27, -18, -12, -4, 0, -22, -25, -21,
  -22, -26, -30, -30, -28, -26, -26, -25, -26, -31, -31, -31, -31, -31, -31, -31, -31,
];
/** A hard first hit, a softer body and a short tail: length in milliseconds and level in dB. */
const SHAPE: Array<[number, number]> = [[120, -22], [180, -28], [60, -42]];

/** Spreads the partials in time. All starting together they would make sharp spikes and a thin sound. */
const phaseOf = (partial: number) => (Math.PI * partial * partial) / PARTIALS_DB.length;

function toneAt(seconds: number): number {
  return PARTIALS_DB.reduce((sum, decibels, partial) => {
    const hertz = (FIRST_PARTIAL + partial + 0.5) * SPACING_HZ;
    return sum + fromDecibels(decibels) * Math.sin(2 * Math.PI * hertz * seconds + phaseOf(partial));
  }, 0);
}

const rasp = (length: number, startsAt: number) => Float64Array.from({ length }, (_, index) => toneAt((startsAt + index) / RATE));

/** The buzz that opens an important announcement. Made from tones, there is no sound file. */
export function buzz(): Float64Array {
  let startsAt = 0;
  return joined(...SHAPE.map(([milliseconds, level]) => {
    const part = faded(atLevel(rasp(samplesIn(milliseconds), startsAt), level));
    startsAt += part.length;
    return part;
  }));
}
