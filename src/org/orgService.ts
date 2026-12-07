import { randomBytes } from "node:crypto";
import type { OrgUnit, OrgUnitKind, OrgUnitRequest } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";

const MAX_UNITS = 1000;
const PARENT_KIND: Record<OrgUnitKind, OrgUnitKind | null> = { region: null, site: "region", department: "site" };

/** What else has to follow a change of the organisation. */
export interface OrgFollowers {
  /** newName is undefined when the department is deleted. */
  onDepartment(oldName: string, newName: string | undefined): Promise<void>;
  onSiteDeleted(siteId: string): Promise<void>;
  onChanged(): void;
}

export class OrgService {
  private constructor(
    private readonly collection: Collection<OrgUnit>,
    private units: OrgUnit[],
    private readonly followers: OrgFollowers,
  ) {}

  static async load(database: Database, followers: OrgFollowers): Promise<OrgService> {
    const collection = database.collection<OrgUnit>("org_units");
    return new OrgService(collection, await collection.all(), followers);
  }

  list(): OrgUnit[] {
    return [...this.units].sort((a, b) => a.name.localeCompare(b.name));
  }

  isSite(unitId: string): boolean {
    return this.units.some((unit) => unit.id === unitId && unit.kind === "site");
  }

  async create(request: OrgUnitRequest, actor: string): Promise<OrgUnit> {
    if (this.units.length >= MAX_UNITS) throw new HttpError(400, "invalid_command", `No more than ${MAX_UNITS} units can be kept`);
    this.check(request);
    const unit: OrgUnit = { ...request, id: `org-${randomBytes(6).toString("hex")}` };
    this.units.push(unit);
    await this.collection.put(unit.id, unit);
    this.changed("org.created", actor, unit);
    return unit;
  }

  async update(unitId: string, request: OrgUnitRequest, actor: string): Promise<OrgUnit> {
    const unit = this.require(unitId);
    if (request.kind !== unit.kind) throw new HttpError(400, "invalid_command", "The kind of a unit cannot change");
    this.check(request, unitId);
    const oldName = unit.name;
    Object.assign(unit, { name: request.name, parentId: request.parentId, address: request.address });
    await this.collection.put(unit.id, unit);
    if (unit.kind === "department" && oldName !== unit.name) await this.followers.onDepartment(oldName, unit.name);
    this.changed("org.updated", actor, unit);
    return unit;
  }

  /** Children stay, without a parent. */
  async remove(unitId: string, actor: string): Promise<void> {
    const unit = this.require(unitId);
    this.units = this.units.filter((candidate) => candidate !== unit);
    await this.collection.delete(unit.id);
    for (const child of this.units.filter((candidate) => candidate.parentId === unit.id)) {
      child.parentId = undefined;
      await this.collection.put(child.id, child);
    }
    if (unit.kind === "department") await this.followers.onDepartment(unit.name, undefined);
    if (unit.kind === "site") await this.followers.onSiteDeleted(unit.id);
    this.changed("org.removed", actor, unit);
  }

  private check({ kind, name, parentId }: OrgUnitRequest, ownId?: string): void {
    const isTaken = this.units.some((unit) => unit.id !== ownId && unit.kind === kind && unit.name.toLowerCase() === name.toLowerCase());
    if (isTaken) throw new HttpError(400, "invalid_command", `There is already a ${kind} called "${name}"`);
    if (!parentId) return;
    const parent = this.units.find((unit) => unit.id === parentId);
    if (!parent || parent.kind !== PARENT_KIND[kind]) throw new HttpError(400, "invalid_command", `A ${kind} cannot be placed there`);
  }

  private require(unitId: string): OrgUnit {
    const unit = this.units.find((candidate) => candidate.id === unitId);
    if (!unit) throw new HttpError(404, "not_found", `Unknown unit "${unitId}"`);
    return unit;
  }

  private changed(event: string, actor: string, unit: OrgUnit): void {
    log(event, { actor, kind: unit.kind, unitId: unit.id });
    this.followers.onChanged();
  }
}
