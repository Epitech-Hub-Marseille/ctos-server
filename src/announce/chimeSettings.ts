import type { Collection, Database } from "../db/database.js";
import { CHIME_SLOTS, isChime, type ChimeSlot } from "./chimes.js";

export type ChimeChoice = Record<ChimeSlot, string>;

/** Nothing of ctOS is the default any more: the campus chimes are. */
const DEFAULTS: ChimeChoice = { normal: "campus-info", critical: "campus-warning", notice: "campus-warning", emergency: "campus-critical" };
const ID = "chimes";

type Stored = Partial<ChimeChoice> & { id: string };

/** Which chime opens each kind of announcement. One choice for the whole server. */
export class ChimeSettings {
  private constructor(
    private readonly collection: Collection<Stored> | null,
    private chosen: Partial<ChimeChoice>,
  ) {}

  static inMemory(): ChimeSettings {
    return new ChimeSettings(null, {});
  }

  static async load(database: Database): Promise<ChimeSettings> {
    const collection = database.collection<Stored>("announcement_chimes");
    const { id: _id, ...stored } = (await collection.get(ID)) ?? { id: ID };
    return new ChimeSettings(collection, stored);
  }

  get(): ChimeChoice {
    const choice = { ...DEFAULTS };
    for (const slot of CHIME_SLOTS) {
      const wanted = this.chosen[slot];
      if (wanted && isChime(wanted)) choice[slot] = wanted;
    }
    return choice;
  }

  async set(changes: Partial<ChimeChoice>): Promise<void> {
    this.chosen = { ...this.chosen, ...changes };
    await this.collection?.put(ID, { id: ID, ...this.chosen });
  }
}
