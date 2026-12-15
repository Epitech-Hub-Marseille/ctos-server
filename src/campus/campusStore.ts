import type { CampusMap, MapDoor } from "@ctos/contract";
import { validateCampusMap } from "@ctos/contract";
import { createHash } from "node:crypto";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";
import seed from "./marseille-adriana.json" with { type: "json" };

const MAP_KEY = "map";
const SEED_KEY = "seed";

/** Makes the pseudo door that opens a map door, and tells the id of it. */
export interface DoorRecords {
  ensure(door: MapDoor): Promise<string>;
}

/**
 * The map of the building. It starts as the one read off the plans and is kept in the database once
 * somebody changes it. A save is refused when it was made from an older version than the live one.
 */
export class CampusStore {
  private constructor(private readonly records: Collection<CampusMap>, private map: CampusMap, private readonly doors: DoorRecords) {}

  static async load(database: Database, doors: DoorRecords): Promise<CampusStore> {
    const records = database.collection<CampusMap>("campus");
    let stored = await records.get(MAP_KEY);
    // The map shipped with the server was redrawn: the stored one is replaced by it, and what the admins marked is kept.
    // Without this a server updated with a better map would go on with the old drawing for ever.
    const shipped = seed as unknown as CampusMap;
    const digest = createHash("sha256").update(JSON.stringify(seed)).digest("hex");
    const known = (await records.get(SEED_KEY)) as unknown as { digest: string } | undefined;
    if (stored && known?.digest !== digest) {
      stored = CampusStore.adopt(shipped, stored);
      await records.put(MAP_KEY, stored);
      log("campus.map_replaced", { version: stored.version });
    }
    await records.put(SEED_KEY, { digest } as unknown as CampusMap);
    const map = stored ?? shipped;
    const problems = validateCampusMap(map);
    if (problems.length > 0) throw new Error(`The campus map is not usable: ${problems.slice(0, 5).join("; ")}`);
    return new CampusStore(records, structuredClone(map), doors);
  }

  /** The shipped map, with the doors the admins have made autonomous and the dock they have measured. */
  private static adopt(shipped: CampusMap, stored: CampusMap): CampusMap {
    const marked = new Map(stored.doors.filter((door) => door.autonomous).map((door) => [door.id, door]));
    const doors = shipped.doors.map((door) => {
      const before = marked.get(door.id);
      return before && door.kind === "keycard" ? { ...door, autonomous: true, doorId: before.doorId } : door;
    });
    const dock = stored.dock && !stored.dock.assumed ? stored.dock : shipped.dock;
    return { ...structuredClone(shipped), doors, dock, version: stored.version + 1 };
  }

  get(): CampusMap {
    return this.map;
  }

  /** Replaces the map. The caller says which version it edited. Throws HttpError. */
  async replace(next: CampusMap, actor: string): Promise<CampusMap> {
    const problems = validateCampusMap(next);
    if (problems.length > 0) throw new HttpError(400, "invalid_command", problems.slice(0, 5).join("; "));
    if (next.version !== this.map.version) {
      throw new HttpError(409, "invalid_command", "The map was changed by somebody else, reload it and redo the change");
    }
    this.map = { ...structuredClone(next), version: this.map.version + 1 };
    await this.records.put(MAP_KEY, this.map);
    log("campus.map", { actor, version: this.map.version });
    return this.map;
  }

  /** Marks a keycard door as one the robot may have opened, or takes the mark off. Throws HttpError. */
  async setAutonomous(doorId: string, autonomous: boolean, actor: string): Promise<CampusMap> {
    const door = this.map.doors.find((candidate) => candidate.id === doorId);
    if (!door) throw new HttpError(404, "not_found", "Unknown door on the map");
    if (autonomous && door.kind !== "keycard") {
      throw new HttpError(400, "invalid_command", `${door.name} is not a keycard door, only keycard doors can be autonomous`);
    }
    if (autonomous && !door.doorId) door.doorId = await this.doors.ensure(door);
    door.autonomous = autonomous;
    this.map = { ...this.map, version: this.map.version + 1 };
    await this.records.put(MAP_KEY, this.map);
    log("campus.door", { actor, doorId, autonomous });
    return this.map;
  }

  /** Where the charging station is, as measured. */
  async setDock(dock: CampusMap["dock"], actor: string): Promise<void> {
    this.map = { ...this.map, dock, version: this.map.version + 1 };
    await this.records.put(MAP_KEY, this.map);
    log("campus.dock", { actor });
  }
}
