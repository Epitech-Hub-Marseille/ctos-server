import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";

interface Template {
  personId: string;
  vectors: number[][];
}

/**
 * The face signatures the server keeps. Those of an enrolment wait in memory until the person has
 * accepted and the device reports success. Never sent to a console.
 */
export class FaceTemplates {
  /** Signatures on their way for the enrolment each device is doing. */
  private readonly pending = new Map<string, { personId: string; vectors: Array<Promise<number[] | null>> }>();

  private constructor(
    private readonly collection: Collection<Template>,
    private readonly kept: Map<string, number[][]>,
    /** False without a vision service: nothing is recognised here and devices send nothing. */
    readonly isRecognising: boolean,
  ) {}

  static async load(database: Database, isRecognising: boolean): Promise<FaceTemplates> {
    const collection = database.collection<Template>("faceTemplates");
    const kept = new Map((await collection.all()).map((template) => [template.personId, template.vectors]));
    return new FaceTemplates(collection, kept, isRecognising);
  }

  of(personId: string): number[][] | undefined {
    return this.kept.get(personId);
  }

  /** @param vector resolves with null for a picture that showed no single face */
  offer(deviceId: string, personId: string, vector: Promise<number[] | null>): void {
    let waiting = this.pending.get(deviceId);
    if (waiting?.personId !== personId) {
      waiting = { personId, vectors: [] };
      this.pending.set(deviceId, waiting);
    }
    waiting.vectors.push(vector);
  }

  /** The enrolment succeeded: what was offered for it replaces what was known of the person. */
  async keep(deviceId: string, personId: string): Promise<void> {
    const waiting = this.pending.get(deviceId);
    this.pending.delete(deviceId);
    if (waiting?.personId !== personId) return;
    const vectors = (await Promise.all(waiting.vectors)).filter((vector) => vector !== null);
    if (vectors.length === 0) return;
    this.kept.set(personId, vectors);
    await this.collection.put(personId, { personId, vectors });
    log("faces.kept", { deviceId, personId, pictures: vectors.length });
  }

  /** The enrolment on this device did not succeed. */
  discard(deviceId: string): void {
    this.pending.delete(deviceId);
  }

  async forget(personId: string): Promise<void> {
    this.kept.delete(personId);
    await this.collection.delete(personId);
  }
}
