import { randomBytes } from "node:crypto";
import type { Sound, SoundUpload } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { measureClip } from "./pcm.js";

const MAX_SOUNDS = 50;

export type StoredSound = Sound & { data: string };

/** Clips of the soundboard, shared by all operators. Only their descriptions are kept in memory. */
export class SoundStore {
  private constructor(
    private readonly collection: Collection<StoredSound>,
    private sounds: Sound[],
  ) {}

  static async load(database: Database): Promise<SoundStore> {
    const collection = database.collection<StoredSound>("sounds");
    return new SoundStore(collection, (await collection.all()).map(describe));
  }

  list(): Sound[] {
    return [...this.sounds].sort((a, b) => a.name.localeCompare(b.name));
  }

  async add({ name, data }: SoundUpload, createdBy: string): Promise<Sound> {
    if (this.sounds.length >= MAX_SOUNDS) {
      throw new HttpError(400, "invalid_command", `The soundboard holds ${MAX_SOUNDS} sounds, remove one first`);
    }
    const stored: StoredSound = {
      id: `snd-${randomBytes(6).toString("hex")}`,
      name,
      durationMs: measureClip(data),
      createdBy,
      createdAt: new Date().toISOString(),
      data,
    };
    this.sounds.push(describe(stored));
    await this.collection.put(stored.id, stored);
    return describe(stored);
  }

  /** The clip with its sound data. Throws HttpError when there is none. */
  async load(id: string): Promise<StoredSound> {
    const stored = await this.collection.get(id);
    if (!stored) throw new HttpError(404, "not_found", `Unknown sound "${id}"`);
    return stored;
  }

  async remove(id: string): Promise<void> {
    if (!this.sounds.some((sound) => sound.id === id)) throw new HttpError(404, "not_found", `Unknown sound "${id}"`);
    this.sounds = this.sounds.filter((sound) => sound.id !== id);
    await this.collection.delete(id);
  }
}

function describe({ id, name, durationMs, createdBy, createdAt }: StoredSound): Sound {
  return { id, name, durationMs, createdBy, createdAt };
}
