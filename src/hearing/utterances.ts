/** Cuts a live stream of 16 bit mono PCM at 16 kHz into utterances, so each can be turned into text. */
export const SAMPLE_RATE = 16_000;
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;
/** A pause this long ends an utterance. */
const PAUSE_MS = 700;
/** Cut even without a pause, so a long talk shows up while it goes on. */
const MAX_UTTERANCE_MS = 8_000;
/** Shorter than this is a knock or a click. */
const MIN_SPEECH_MS = 300;
/** Kept from before the first loud piece, which would otherwise lose the start of the first word. */
const LEAD_MS = 300;
/** Loudness is the root mean square of a piece, 1 being full scale. */
const QUIETEST_SPEECH = 0.012;
const SPEECH_OVER_NOISE = 2.5;
/** How fast the idea of the background noise follows a room that got louder. */
const NOISE_ADAPT = 0.05;

export function loudness(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index++) sum += (pcm.readInt16LE(index * 2) / 32768) ** 2;
  return Math.sqrt(sum / samples);
}

/**
 * Speech is what stands out from the background noise of the room. This only decides where to cut: the
 * transcriber has its own voice detection and returns nothing for a noise that got through here.
 */
export class Utterances {
  private pieces: Buffer[] = [];
  private lead: Buffer[] = [];
  private speechMs = 0;
  private pauseMs = 0;
  private noise = QUIETEST_SPEECH / SPEECH_OVER_NOISE;

  /** Takes the next piece. Returns an utterance when this piece ends one. */
  add(piece: Buffer): Buffer | null {
    const level = loudness(piece);
    const durationMs = piece.length / BYTES_PER_MS;
    const isSpeech = level > Math.max(QUIETEST_SPEECH, this.noise * SPEECH_OVER_NOISE);
    if (!isSpeech) this.noise += (level - this.noise) * NOISE_ADAPT;
    if (this.pieces.length === 0 && !isSpeech) return this.keepAsLead(piece);

    if (this.pieces.length === 0) this.pieces = this.lead.splice(0);
    this.pieces.push(piece);
    this.speechMs += isSpeech ? durationMs : 0;
    this.pauseMs = isSpeech ? 0 : this.pauseMs + durationMs;
    const isLong = this.pieces.reduce((total, kept) => total + kept.length, 0) >= MAX_UTTERANCE_MS * BYTES_PER_MS;
    return this.pauseMs >= PAUSE_MS || isLong ? this.finish() : null;
  }

  private keepAsLead(piece: Buffer): null {
    this.lead.push(piece);
    while (this.lead.reduce((total, kept) => total + kept.length, 0) > LEAD_MS * BYTES_PER_MS) this.lead.shift();
    return null;
  }

  private finish(): Buffer | null {
    const utterance = this.speechMs >= MIN_SPEECH_MS ? Buffer.concat(this.pieces) : null;
    this.pieces = [];
    this.speechMs = 0;
    this.pauseMs = 0;
    return utterance;
  }
}
