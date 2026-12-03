/** Small signal helpers for 16 kHz sound as floating point samples, full scale being 1. */

export const RATE = 16_000;

export const samplesIn = (milliseconds: number) => Math.round((RATE * milliseconds) / 1_000);
export const fromDecibels = (decibels: number) => 10 ** (decibels / 20);

export function fromPcm(pcm: Buffer): Float64Array {
  return Float64Array.from({ length: Math.floor(pcm.length / 2) }, (_, index) => pcm.readInt16LE(index * 2) / 32768);
}

export function toPcm(samples: Float64Array): Buffer {
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), index * 2));
  return pcm;
}

export function loudness(samples: Float64Array): number {
  const energy = samples.reduce((sum, sample) => sum + sample * sample, 0);
  return Math.sqrt(energy / Math.max(1, samples.length));
}

/** Scales the samples to the given average level in dB below full scale. */
export function atLevel(samples: Float64Array, decibels: number): Float64Array {
  const present = loudness(samples);
  if (present === 0) return samples;
  const gain = fromDecibels(decibels) / present;
  return samples.map((sample) => sample * gain);
}

/** Above this share of full scale, peaks are bent instead of cut. */
const KNEE = 0.7;

/** Keeps loud sound within full scale without the harsh edge of clipping. */
export function limited(samples: Float64Array): Float64Array {
  const room = 1 - KNEE;
  return samples.map((sample) => {
    const size = Math.abs(sample);
    return size <= KNEE ? sample : Math.sign(sample) * (KNEE + room * Math.tanh((size - KNEE) / room));
  });
}

/** Short ramps at both ends, without them a cut sound clicks. */
export function faded(samples: Float64Array, milliseconds = 3): Float64Array {
  const ramp = samplesIn(milliseconds);
  return samples.map((sample, index) => sample * Math.min(1, index / ramp, (samples.length - 1 - index) / ramp));
}

type Pass = "low" | "high";

/** Second order filter, coefficients as in the Audio EQ Cookbook of Robert Bristow-Johnson. */
function secondOrder(samples: Float64Array, pass: Pass, hertz: number, q: number): Float64Array {
  const angle = (2 * Math.PI * hertz) / RATE;
  const cos = Math.cos(angle);
  const alpha = Math.sin(angle) / (2 * q);
  const edge = pass === "low" ? (1 - cos) / 2 : (1 + cos) / 2;
  const middle = pass === "low" ? 1 - cos : -(1 + cos);
  const output = new Float64Array(samples.length);
  let [in1, in2, out1, out2] = [0, 0, 0, 0];
  samples.forEach((input, index) => {
    const value = (edge * input + middle * in1 + edge * in2 + 2 * cos * out1 - (1 - alpha) * out2) / (1 + alpha);
    [in2, in1, out2, out1] = [in1, input, out1, value];
    output[index] = value;
  });
  return output;
}

/** The two stages of a fourth order Butterworth filter. */
const BUTTERWORTH_Q = [0.541, 1.307];

export function bandLimited(samples: Float64Array, fromHertz: number, toHertz: number): Float64Array {
  return BUTTERWORTH_Q.reduce((signal, q) => secondOrder(secondOrder(signal, "high", fromHertz, q), "low", toHertz, q), samples);
}

/** White noise that is the same on every run, so that announcements can be compared. */
export function noise(length: number, seed: number): Float64Array {
  let state = seed;
  return Float64Array.from({ length }, () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x8000_0000 - 1;
  });
}

export function joined(...parts: Float64Array[]): Float64Array {
  const whole = new Float64Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
