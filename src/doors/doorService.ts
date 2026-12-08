import { randomBytes } from "node:crypto";
import type { Door, DoorRequest, DoorState, OrgUnit, SessionUser } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";

const MAX_DOORS = 100;

export interface DoorContext {
  /** The clearance rules, applied to a door as to a department of its site. */
  canView: (user: SessionUser, unit: OrgUnit) => boolean;
  /** Told of every change made, so it can raise an alert. */
  onOverride: (door: Door, actor: string) => void;
}

/** Pseudo doors with a state and a required clearance (decision 0022). No hardware is behind them. */
export class DoorService {
  private constructor(private readonly store: Collection<Door>, private doors: Door[], private readonly context: DoorContext) {}

  static async load(database: Database, context: DoorContext): Promise<DoorService> {
    const store = database.collection<Door>("doors");
    return new DoorService(store, await store.all(), context);
  }

  list(): Door[] {
    return [...this.doors].sort((a, b) => a.name.localeCompare(b.name));
  }

  async add(request: DoorRequest): Promise<Door> {
    if (this.doors.length >= MAX_DOORS) throw new HttpError(400, "invalid_command", `There can be at most ${MAX_DOORS} doors`);
    if (this.doors.some((door) => door.name.toLowerCase() === request.name.toLowerCase())) {
      throw new HttpError(400, "invalid_command", `There is already a door named "${request.name}"`);
    }
    const door: Door = { ...request, id: `dor-${randomBytes(6).toString("hex")}`, state: "locked" };
    this.doors.push(door);
    await this.store.put(door.id, door);
    return door;
  }

  async remove(doorId: string): Promise<void> {
    this.require(doorId);
    this.doors = this.doors.filter((door) => door.id !== doorId);
    await this.store.delete(doorId);
  }

  canOverride(user: SessionUser, door: Door): boolean {
    const unit: OrgUnit = { id: door.id, kind: "department", name: door.name, parentId: door.siteId, requiredLevelIds: door.requiredLevelIds };
    return this.context.canView(user, unit);
  }

  /** Opens or locks a door for somebody whose clearance reaches it. Refusals are logged too. Throws HttpError. */
  async override(doorId: string, state: DoorState, user: SessionUser): Promise<Door> {
    const door = this.require(doorId);
    if (!this.canOverride(user, door)) {
      log("door.refused", { actor: user.username, doorId, state });
      throw new HttpError(403, "forbidden", `Access denied: your clearance does not reach ${door.name}`);
    }
    Object.assign(door, { state, changedBy: user.displayName, changedAt: new Date().toISOString() });
    await this.store.put(door.id, door);
    log("door.override", { actor: user.username, doorId, state });
    this.context.onOverride(door, user.displayName);
    return door;
  }

  private require(doorId: string): Door {
    const door = this.doors.find((candidate) => candidate.id === doorId);
    if (!door) throw new HttpError(404, "not_found", "Unknown door");
    return door;
  }
}
