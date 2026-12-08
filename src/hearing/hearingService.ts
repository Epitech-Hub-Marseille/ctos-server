import type { TranscriptLine } from "@ctos/contract";
import { log } from "../log.js";
import { loudness, Utterances } from "./utterances.js";
import type { Transcriber } from "./transcriber.js";

/** Lines kept per device. */
const MAX_LINES = 50;
/** Loudness values kept per device for the trace in the visual shell. */
const MAX_LEVELS = 64;
/** An AI that stopped reading is no longer there to listen, so the microphone is let go. */
export const IDLE_STOP_MS = 10 * 60_000;
/** Utterances of one device waiting for the transcriber. More than this and it cannot keep up. */
const MAX_WAITING = 3;

/** Starts and stops the sound of a device, which then arrives through onAudio. */
export type AudioSource = (deviceId: string, aiId: string, isOn: boolean) => void;

interface Ear {
  utterances: Utterances;
  /** Who listens, with the last time each showed it is still there. */
  listeners: Map<string, { since: number; seenAt: number }>;
  levels: number[];
  lines: TranscriptLine[];
  waiting: number;
  queue: Promise<void>;
}

/**
 * Listens to the devices an AI asked for and keeps what was said as text, in memory only (decision 0023).
 * The sound itself is dropped once transcribed, and neither sound nor words are logged.
 */
export class HearingService {
  private readonly ears = new Map<string, Ear>();
  private readonly waiters = new Set<() => void>();
  private seq = 0;

  constructor(
    /** Null without a voice service: nothing can be transcribed. */
    private readonly transcriber: Transcriber | null,
    private readonly source: AudioSource,
    private readonly now: () => number = Date.now,
  ) {}

  get canTranscribe(): boolean {
    return this.transcriber !== null;
  }

  listen(deviceId: string, aiId: string): void {
    let ear = this.ears.get(deviceId);
    if (!ear) {
      ear = { utterances: new Utterances(), listeners: new Map(), levels: [], lines: [], waiting: 0, queue: Promise.resolve() };
      this.ears.set(deviceId, ear);
    }
    if (ear.listeners.has(aiId)) return this.touch(aiId);
    ear.listeners.set(aiId, { since: this.seq, seenAt: this.now() });
    this.source(deviceId, aiId, true);
  }

  stop(deviceId: string, aiId: string): boolean {
    const ear = this.ears.get(deviceId);
    if (!ear?.listeners.delete(aiId)) return false;
    this.source(deviceId, aiId, false);
    if (ear.listeners.size === 0) this.ears.delete(deviceId);
    this.wake();
    return true;
  }

  stopAll(aiId: string): void {
    for (const deviceId of this.listenedBy(aiId)) this.stop(deviceId, aiId);
  }

  listenedBy(aiId: string): string[] {
    return [...this.ears].filter(([, ear]) => ear.listeners.has(aiId)).map(([deviceId]) => deviceId);
  }

  /** The AI did something, so it is still there. */
  touch(aiId: string): void {
    for (const ear of this.ears.values()) {
      const listener = ear.listeners.get(aiId);
      if (listener) listener.seenAt = this.now();
    }
  }

  /** Stops listening for AIs that went quiet. Run now and then. */
  dropIdle(): void {
    for (const [deviceId, ear] of this.ears) {
      for (const [aiId, listener] of ear.listeners) {
        if (this.now() - listener.seenAt >= IDLE_STOP_MS) this.stop(deviceId, aiId);
      }
    }
  }

  onAudio(deviceId: string, data: string): void {
    const ear = this.ears.get(deviceId);
    if (!ear) return;
    const pcm = Buffer.from(data, "base64");
    ear.levels.push(Math.round(loudness(pcm) * 1000) / 1000);
    if (ear.levels.length > MAX_LEVELS) ear.levels.shift();
    const utterance = ear.utterances.add(pcm);
    if (utterance) this.transcribe(deviceId, ear, utterance);
  }

  levelsOf(deviceId: string): number[] {
    return this.ears.get(deviceId)?.levels ?? [];
  }

  /** What was said on the devices this AI listens to, since it started listening and after `afterSeq`. */
  heardBy(aiId: string, afterSeq = 0): TranscriptLine[] {
    return [...this.ears.values()]
      .flatMap((ear) => {
        const listener = ear.listeners.get(aiId);
        return listener ? ear.lines.filter((line) => line.seq > Math.max(afterSeq, listener.since)) : [];
      })
      .sort((a, b) => a.seq - b.seq);
  }

  /** Like heardBy, but when there is nothing yet, waits for the next words or the end of `waitMs`. */
  async next(aiId: string, afterSeq: number, waitMs: number): Promise<TranscriptLine[]> {
    this.touch(aiId);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const lines = this.heardBy(aiId, afterSeq);
      const left = deadline - Date.now();
      if (lines.length > 0 || left <= 0 || this.listenedBy(aiId).length === 0) return lines;
      await this.nextChange(left);
    }
  }

  /** Resolves once everything heard so far is text. */
  async settled(): Promise<void> {
    await Promise.all([...this.ears.values()].map((ear) => ear.queue));
  }

  private nextChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  private wake(): void {
    [...this.waiters].forEach((done) => done());
  }

  private transcribe(deviceId: string, ear: Ear, utterance: Buffer): void {
    if (!this.transcriber || ear.waiting >= MAX_WAITING) return;
    ear.waiting++;
    const at = new Date(this.now()).toISOString();
    ear.queue = ear.queue
      .then(() => this.transcriber!(utterance))
      .then((text) => {
        if (!text) return;
        ear.lines.push({ seq: ++this.seq, deviceId, at, text });
        if (ear.lines.length > MAX_LINES) ear.lines.shift();
        this.wake();
      })
      .catch((error: unknown) => log("hearing.failed", { deviceId, cause: error instanceof Error ? error.message : String(error) }))
      .finally(() => void ear.waiting--);
  }
}
