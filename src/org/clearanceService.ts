import { randomBytes } from "node:crypto";
import type {
  ClearanceGrant, ClearanceGrantRequest, ClearanceLevel, ClearanceLevelRequest, ClearanceScheme, OrgUnit,
  PersonClearance, Role, SessionUser,
} from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";
import { CLEARANCE_PRESETS } from "./clearancePresets.js";

const MAX_LEVELS = 40;
const MAX_GRANTS = 2000;

/** What clearance needs to know about a person to apply the grants. */
export interface ClearedPerson {
  id: string;
  departmentIds: string[];
}

export interface ClearanceContext {
  units(): OrgUnit[];
  personByEmail(email: string | undefined): ClearedPerson | undefined;
  onChanged(): void;
}

/** Who someone is, as far as grants are concerned. */
interface Holder {
  role?: Role;
  person?: ClearedPerson;
}

/** The clearance scale, who holds which level and what that opens (decision 0017). */
export class ClearanceService {
  private constructor(
    private readonly levelStore: Collection<ClearanceLevel>,
    private readonly grantStore: Collection<ClearanceGrant>,
    private levels: ClearanceLevel[],
    private grants: ClearanceGrant[],
    private readonly context: ClearanceContext,
  ) {}

  static async load(database: Database, context: ClearanceContext): Promise<ClearanceService> {
    const levels = database.collection<ClearanceLevel>("clearance_levels");
    const grants = database.collection<ClearanceGrant>("clearance_grants");
    return new ClearanceService(levels, grants, await levels.all(), await grants.all(), context);
  }

  scheme(): ClearanceScheme {
    return { levels: [...this.levels].sort((a, b) => a.rank - b.rank), grants: [...this.grants], presets: CLEARANCE_PRESETS };
  }

  /** Whether the user may see inside a site, department or project. Admins always may. */
  canView(user: SessionUser, unit: OrgUnit): boolean {
    if (user.role === "admin" || !unit.requiredLevelId) return true;
    const required = this.levels.find((level) => level.id === unit.requiredLevelId);
    if (!required) return false; // a requirement naming a level that is gone stays closed
    const siteId = unit.kind === "site" ? unit.id : unit.kind === "department" ? unit.parentId : undefined;
    const held = this.highest({ role: user.role, person: this.context.personByEmail(user.email) }, siteId);
    return held !== undefined && held.rank >= required.rank;
  }

  /** Units as this user may see them: locked ones keep their name and place in the organisation only. */
  visibleUnits(user: SessionUser): OrgUnit[] {
    return this.context.units().map((unit) =>
      this.canView(user, unit)
        ? unit
        : { id: unit.id, kind: unit.kind, name: unit.name, parentId: unit.parentId, requiredLevelId: unit.requiredLevelId, restricted: true },
    );
  }

  requireView(user: SessionUser, unitId: string): void {
    const unit = this.context.units().find((candidate) => candidate.id === unitId);
    if (unit && !this.canView(user, unit)) throw new HttpError(403, "forbidden", `Your clearance does not open ${unit.name}`);
  }

  /** What a person holds: intersite, then each site where it is higher than that. */
  clearancesOf(person: ClearedPerson, role: Role | undefined): PersonClearance[] {
    const holder = { role, person };
    const everywhere = this.highest(holder, undefined);
    const sites = this.context.units().filter((unit) => unit.kind === "site").flatMap((site) => {
      const here = this.highest(holder, site.id);
      return here && here.rank > (everywhere?.rank ?? -Infinity) ? [{ site: site.name, level: here }] : [];
    });
    return [...(everywhere ? [{ level: everywhere }] : []), ...sites].map(({ level, ...place }) => {
      const { code, name, color, rank } = level;
      return { ...place, code, name, color, rank };
    });
  }

  async addLevel(request: ClearanceLevelRequest, actor: string): Promise<ClearanceLevel> {
    if (this.levels.length >= MAX_LEVELS) throw new HttpError(400, "invalid_command", `A scale has at most ${MAX_LEVELS} levels`);
    this.requireFreeCode(request.code);
    const level = { ...request, id: `lvl-${randomBytes(6).toString("hex")}` };
    this.levels.push(level);
    await this.levelStore.put(level.id, level);
    this.changed("clearance.level_added", actor, { levelId: level.id });
    return level;
  }

  async updateLevel(levelId: string, request: ClearanceLevelRequest, actor: string): Promise<ClearanceLevel> {
    const level = this.requireLevel(levelId);
    this.requireFreeCode(request.code, levelId);
    Object.assign(level, request);
    await this.levelStore.put(level.id, level);
    this.changed("clearance.level_changed", actor, { levelId, rank: level.rank });
    return level;
  }

  async removeLevel(levelId: string, actor: string): Promise<void> {
    this.requireLevel(levelId);
    if (this.isInUse(levelId)) {
      throw new HttpError(400, "invalid_command", "This level is granted or required somewhere, remove that first");
    }
    this.levels = this.levels.filter((level) => level.id !== levelId);
    await this.levelStore.delete(levelId);
    this.changed("clearance.level_removed", actor, { levelId });
  }

  async applyPreset(presetId: string, actor: string): Promise<ClearanceLevel[]> {
    const preset = CLEARANCE_PRESETS.find((candidate) => candidate.id === presetId);
    if (!preset) throw new HttpError(404, "not_found", `Unknown preset "${presetId}"`);
    if (this.levels.some((level) => this.isInUse(level.id))) {
      throw new HttpError(400, "invalid_command", "Levels are in use, remove the grants and requirements before replacing the scale");
    }
    for (const level of this.levels) await this.levelStore.delete(level.id);
    this.levels = [];
    for (const level of preset.levels) await this.addLevel(level, actor);
    return this.scheme().levels;
  }

  async grant(request: ClearanceGrantRequest, actor: string): Promise<ClearanceGrant> {
    if (this.grants.length >= MAX_GRANTS) throw new HttpError(400, "invalid_command", "Too many grants");
    this.requireLevel(request.levelId);
    this.requireSubject(request);
    if (request.siteId && !this.unitOfKind(request.siteId, "site")) throw new HttpError(400, "invalid_command", "Unknown site");
    const same = this.grants.find((g) => g.subject === request.subject && g.subjectId === request.subjectId && g.siteId === request.siteId);
    if (same) throw new HttpError(400, "invalid_command", "There is already a level for this one there, remove it first");
    const grant = { ...request, id: `grn-${randomBytes(6).toString("hex")}` };
    this.grants.push(grant);
    await this.grantStore.put(grant.id, grant);
    this.changed("clearance.granted", actor, { ...request });
    return grant;
  }

  async revoke(grantId: string, actor: string): Promise<void> {
    const grant = this.grants.find((candidate) => candidate.id === grantId);
    if (!grant) throw new HttpError(404, "not_found", `Unknown grant "${grantId}"`);
    this.grants = this.grants.filter((candidate) => candidate !== grant);
    await this.grantStore.delete(grantId);
    this.changed("clearance.revoked", actor, { ...grant });
  }

  /** The highest level reaching the holder at a site, or intersite when no site is given. */
  private highest({ role, person }: Holder, siteId: string | undefined): ClearanceLevel | undefined {
    const departments = new Set(person?.departmentIds);
    const ownSites = new Set(this.context.units().filter((u) => departments.has(u.id)).map((u) => u.parentId));
    const reaches = (grant: ClearanceGrant): boolean => {
      if (grant.siteId && grant.siteId !== siteId) return false;
      switch (grant.subject) {
        case "role": return grant.subjectId === role;
        case "person": return grant.subjectId === person?.id;
        case "department": return departments.has(grant.subjectId);
        case "site": return ownSites.has(grant.subjectId);
      }
    };
    return this.grants
      .filter(reaches)
      .flatMap((grant) => this.levels.find((level) => level.id === grant.levelId) ?? [])
      .sort((a, b) => b.rank - a.rank)[0];
  }

  private isInUse(levelId: string): boolean {
    return this.grants.some((grant) => grant.levelId === levelId) || this.context.units().some((unit) => unit.requiredLevelId === levelId);
  }

  private requireSubject({ subject, subjectId }: ClearanceGrantRequest): void {
    if (subject === "role") {
      // Admins see everything: there is nothing to give them, and nothing to take away.
      if (subjectId !== "viewer" && subjectId !== "operator") {
        throw new HttpError(400, "invalid_command", "Only the viewer and operator groups take a level, admins see everything");
      }
    } else if (subject !== "person" && !this.unitOfKind(subjectId, subject)) {
      throw new HttpError(400, "invalid_command", `Unknown ${subject}`);
    }
  }

  private unitOfKind(id: string, kind: OrgUnit["kind"]): OrgUnit | undefined {
    return this.context.units().find((unit) => unit.id === id && unit.kind === kind);
  }

  private requireLevel(levelId: string): ClearanceLevel {
    const level = this.levels.find((candidate) => candidate.id === levelId);
    if (!level) throw new HttpError(404, "not_found", `Unknown clearance level "${levelId}"`);
    return level;
  }

  private requireFreeCode(code: string, ownId?: string): void {
    if (this.levels.some((level) => level.id !== ownId && level.code.toLowerCase() === code.toLowerCase())) {
      throw new HttpError(400, "invalid_command", `There is already a level "${code}"`);
    }
  }

  private changed(event: string, actor: string, fields: Record<string, unknown>): void {
    log(event, { actor, ...fields });
    this.context.onChanged();
  }
}
