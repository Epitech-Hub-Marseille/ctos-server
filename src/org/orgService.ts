import { randomBytes } from "node:crypto";
import { requirementOf, type OrgUnit, type OrgUnitKind, type OrgUnitRequest } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";

const MAX_UNITS = 1000;
const PARENT_KIND: Record<OrgUnitKind, OrgUnitKind | null> = { region: null, site: "region", department: "site", project: null };

/** What else has to follow a change of the organisation. */
export interface OrgFollowers {
  /** newName is undefined when the project is deleted. */
  onProject(oldName: string, newName: string | undefined): Promise<void>;
  onDepartmentDeleted(departmentId: string): Promise<void>;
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
    const units: Array<OrgUnit & { requiredLevelId?: string }> = await collection.all();
    // Units used to require a single level. Left unconverted, those would open to everyone.
    for (const unit of units.filter((candidate) => candidate.requiredLevelId)) {
      unit.requiredLevelIds = [unit.requiredLevelId!];
      delete unit.requiredLevelId;
      await collection.put(unit.id, unit);
    }
    return new OrgService(collection, units, followers);
  }

  list(): OrgUnit[] {
    return [...this.units].sort((a, b) => a.name.localeCompare(b.name));
  }

  isSite(unitId: string): boolean {
    return this.units.some((unit) => unit.id === unitId && unit.kind === "site");
  }

  isDepartment(unitId: string): boolean {
    return this.units.some((unit) => unit.id === unitId && unit.kind === "department");
  }

  /** The name of a department, with its site when another department is called the same. */
  departmentLabel(unitId: string): string | undefined {
    const unit = this.units.find((candidate) => candidate.id === unitId && candidate.kind === "department");
    if (!unit) return undefined;
    const isAmbiguous = this.units.some((other) => other !== unit && other.kind === "department" && sameName(other.name, unit.name));
    const site = this.units.find((candidate) => candidate.id === unit.parentId);
    return isAmbiguous ? `${unit.name} (${site?.name ?? "no site"})` : unit.name;
  }

  /** Whether a department can be named to anyone, without a clearance. */
  isOpenDepartment(unitId: string): boolean {
    const unit = this.units.find((candidate) => candidate.id === unitId && candidate.kind === "department");
    return unit !== undefined && !requirementOf(unit, this.units);
  }

  /** The department of this name, created without a site when there is none. For names stored before departments were units. */
  async ensureDepartment(name: string): Promise<string> {
    const found = this.units.find((unit) => unit.kind === "department" && sameName(unit.name, name));
    return found?.id ?? (await this.create({ kind: "department", name }, "migration")).id;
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
    // Replaced whole: a field left out of the request was emptied.
    const next: OrgUnit = { ...request, id: unit.id };
    this.units = this.units.map((candidate) => (candidate === unit ? next : candidate));
    await this.collection.put(next.id, next);
    if (next.kind === "project" && oldName !== next.name) await this.followers.onProject(oldName, next.name);
    this.changed("org.updated", actor, next);
    return next;
  }

  /** Children stay, without a parent. */
  async remove(unitId: string, actor: string): Promise<void> {
    const unit = this.require(unitId);
    this.units = this.units.filter((candidate) => candidate !== unit);
    await this.collection.delete(unit.id);
    for (const child of this.units.filter((candidate) => candidate.parentId === unit.id)) {
      // Two sites may each have had a department of this name: without a site they have to differ.
      if (this.isTaken(child.kind, child.name, undefined, child.id)) child.name = `${child.name} (${unit.name})`.slice(0, 48);
      child.parentId = undefined;
      await this.collection.put(child.id, child);
    }
    if (unit.kind === "project") await this.followers.onProject(unit.name, undefined);
    if (unit.kind === "department") await this.followers.onDepartmentDeleted(unit.id);
    if (unit.kind === "site") await this.followers.onSiteDeleted(unit.id);
    this.changed("org.removed", actor, unit);
  }

  private check({ kind, name, parentId }: OrgUnitRequest, ownId?: string): void {
    if (this.isTaken(kind, name, parentId, ownId)) throw new HttpError(400, "invalid_command", this.takenMessage(kind, name, parentId));
    if (!parentId) return;
    const parent = this.units.find((unit) => unit.id === parentId);
    if (!parent || parent.kind !== PARENT_KIND[kind]) throw new HttpError(400, "invalid_command", `A ${kind} cannot be placed there`);
  }

  /** Names the site, so that a department placed on another one than intended is noticed. */
  private takenMessage(kind: OrgUnitKind, name: string, parentId: string | undefined): string {
    if (kind !== "department") return `There is already a ${kind} called "${name}"`;
    const site = this.units.find((unit) => unit.id === parentId);
    return site
      ? `The site ${site.name} already has a department called "${name}". Check which site is chosen`
      : `There is already a department called "${name}" without a site. Choose the site it belongs to`;
  }

  /** Departments only have to differ from the others of their site. */
  private isTaken(kind: OrgUnitKind, name: string, parentId: string | undefined, ownId?: string): boolean {
    return this.units.some(
      (unit) => unit.id !== ownId && unit.kind === kind && sameName(unit.name, name) && (kind !== "department" || unit.parentId === parentId),
    );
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

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
