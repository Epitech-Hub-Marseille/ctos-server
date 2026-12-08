import { randomBytes } from "node:crypto";
import { RESTRICTED_NAME, requirementOf } from "@ctos/contract";
import type {
  ClearanceGrant, ClearanceGrantRequest, ClearanceKind, ClearanceLevel, ClearanceLevelRequest, ClearanceScheme, OrgUnit,
  Person, PersonClearance, Role, SessionUser,
} from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";
import { CLEARANCE_PRESETS } from "./clearancePresets.js";

const MAX_KINDS = 30;
const MAX_LEVELS_PER_KIND = 40;
/** Where levels stored before kinds existed are put. */
const DEFAULT_KIND_NAME = "General";
const MAX_GRANTS = 2000;

/** What clearance needs to know about a person to apply the grants. */
export interface ClearedPerson {
  id: string;
  departmentIds: string[];
}

export interface ClearanceContext {
  units(): OrgUnit[];
  personByEmail(email: string | undefined): ClearedPerson | undefined;
  apiKeyExists(keyId: string): boolean;
  onChanged(): void;
}

/** What is left of a profile the reader may not know: enough to show that somebody is there. */
const anonymous = ({ id, departmentIds }: Person): Person => ({
  id, departmentIds, name: RESTRICTED_NAME, restricted: true, departments: [RESTRICTED_NAME], role: "normal",
  projects: [], systems: [], details: [], links: [], deviceIds: [], status: "profile", createdBy: "", createdAt: "",
});

/** Who someone is, as far as grants are concerned. */
interface Holder {
  role?: Role;
  apiKeyId?: string;
  person?: ClearedPerson;
}

/** The kinds of clearance and their levels, who holds which and what that opens (decision 0017). */
export class ClearanceService {
  private constructor(
    private readonly kindStore: Collection<ClearanceKind>,
    private kinds: ClearanceKind[],
    private readonly levelStore: Collection<ClearanceLevel>,
    private readonly grantStore: Collection<ClearanceGrant>,
    private levels: ClearanceLevel[],
    private grants: ClearanceGrant[],
    private readonly context: ClearanceContext,
  ) {}

  static async load(database: Database, context: ClearanceContext): Promise<ClearanceService> {
    const levels = database.collection<ClearanceLevel>("clearance_levels");
    const grants = database.collection<ClearanceGrant>("clearance_grants");
    const kinds = database.collection<ClearanceKind>("clearance_kinds");
    const service = new ClearanceService(kinds, await kinds.all(), levels, grants, await levels.all(), await grants.all(), context);
    await service.adoptLevelsWithoutKind();
    return service;
  }

  scheme(): ClearanceScheme {
    return {
      kinds: [...this.kinds].sort((a, b) => a.name.localeCompare(b.name)),
      levels: [...this.levels].sort((a, b) => a.rank - b.rank),
      grants: [...this.grants],
      presets: CLEARANCE_PRESETS,
    };
  }

  /** Whether the user may see inside a unit. Admins always may. */
  canView(user: SessionUser, unit: OrgUnit): boolean {
    const requirement = requirementOf(unit, this.context.units());
    if (user.role === "admin" || !requirement) return true;
    const holder = { role: user.role, apiKeyId: user.apiKeyId, person: this.context.personByEmail(user.email) };
    const siteId = unit.kind === "site" ? unit.id : unit.kind === "department" ? unit.parentId : undefined;
    // A level that no longer exists is met by nobody, so it never opens anything.
    const isMet = (levelId: string): boolean => {
      const required = this.levels.find((level) => level.id === levelId);
      if (!required) return false;
      const held = this.highest(holder, required.kindId, siteId);
      return held !== undefined && held.rank >= required.rank;
    };
    const { levelIds, match } = requirement;
    return match === "all" ? levelIds.every(isMet) : levelIds.some(isMet);
  }

  /** Two levels of one kind would be pointless: the lower one already lets the higher one in. */
  checkRequirement(levelIds: string[] = []): void {
    const kinds = levelIds.map((levelId) => this.requireLevel(levelId).kindId);
    if (new Set(kinds).size !== kinds.length) {
      throw new HttpError(400, "invalid_command", "Choose at most one level of each kind");
    }
  }

  /** Units as this user may see them: locked ones keep their kind and place in the organisation only. */
  visibleUnits(user: SessionUser): OrgUnit[] {
    const units = this.context.units().map((unit): OrgUnit => {
      if (this.canView(user, unit)) return unit;
      const { id, kind, parentId, requiredLevelIds, requiredLevelMatch, isOpenToAll } = unit;
      return { id, kind, name: RESTRICTED_NAME, parentId, requiredLevelIds, requiredLevelMatch, isOpenToAll, restricted: true };
    });
    // Sorted again: the position of a locked unit in the list would hint at its name.
    return units.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Profiles as this user may read them. Someone who only belongs to locked departments is not named,
   * and the names of locked departments, projects and sites are replaced on everyone else.
   */
  redactPeople(user: SessionUser, people: Person[]): Person[] {
    const locked = this.context.units().filter((unit) => !this.canView(user, unit));
    if (locked.length === 0) return people;
    const lockedIds = new Set(locked.map((unit) => unit.id));
    const namesOf = (kind: OrgUnit["kind"]) => locked.filter((unit) => unit.kind === kind).map((unit) => unit.name);
    const lockedSites = namesOf("site");
    const lockedProjects = new Set(namesOf("project").map((name) => name.toLowerCase()));
    const unique = (names: string[]) => [...new Set(names)];
    // A department sharing its name with another is labelled "Name (Site)".
    const withoutSite = (label: string) =>
      lockedSites.reduce((text, site) => text.replace(`(${site})`, `(${RESTRICTED_NAME})`), label);

    const ownAddress = user.email?.toLowerCase();
    const isHidden = (person: Person) =>
      person.departmentIds.length > 0
      && person.departmentIds.every((id) => lockedIds.has(id))
      && !(ownAddress && person.email?.toLowerCase() === ownAddress);
    const hiddenIds = new Set(people.filter(isHidden).map((person) => person.id));

    const redacted = people.map((person): Person => (hiddenIds.has(person.id) ? anonymous(person) : {
      ...person,
      ...(person.managerId && hiddenIds.has(person.managerId) ? { managerName: RESTRICTED_NAME } : {}),
      departments: unique(person.departments.map((label, index) =>
        lockedIds.has(person.departmentIds[index]!) ? RESTRICTED_NAME : withoutSite(label))),
      projects: unique(person.projects.map((name) => (lockedProjects.has(name.toLowerCase()) ? RESTRICTED_NAME : name))),
      ...(person.clearances
        ? { clearances: person.clearances.map((held) => (held.site && lockedSites.includes(held.site) ? { ...held, site: RESTRICTED_NAME } : held)) }
        : {}),
    }));
    // Sorted again, as for units: the position in the list would hint at the name.
    return redacted.sort((a, b) => a.name.localeCompare(b.name));
  }

  requireView(user: SessionUser, unitId: string): void {
    const unit = this.context.units().find((candidate) => candidate.id === unitId);
    if (unit && !this.canView(user, unit)) throw new HttpError(403, "forbidden", "Restricted: your clearance does not open this");
  }

  /** What a person holds in each kind: intersite, then each site where it is higher than that. */
  clearancesOf(person: ClearedPerson, role: Role | undefined): PersonClearance[] {
    const holder = { role, person };
    const sites = this.context.units().filter((unit) => unit.kind === "site");
    return this.scheme().kinds.flatMap((kind) => {
      const shown = (level: ClearanceLevel, site?: string): PersonClearance => {
        const { code, name, color, rank } = level;
        return { kind: kind.name, ...(site ? { site } : {}), code, name, color, rank };
      };
      const everywhere = this.highest(holder, kind.id, undefined);
      const higher = sites.flatMap((site) => {
        const here = this.highest(holder, kind.id, site.id);
        return here && here.rank > (everywhere?.rank ?? -Infinity) ? [shown(here, site.name)] : [];
      });
      return [...(everywhere ? [shown(everywhere)] : []), ...higher];
    });
  }

  async addKind(name: string, actor: string): Promise<ClearanceKind> {
    if (this.kinds.length >= MAX_KINDS) throw new HttpError(400, "invalid_command", `There can be at most ${MAX_KINDS} kinds`);
    this.requireFreeKindName(name);
    const kind = { id: `knd-${randomBytes(6).toString("hex")}`, name };
    this.kinds.push(kind);
    await this.kindStore.put(kind.id, kind);
    this.changed("clearance.kind_added", actor, { kindId: kind.id });
    return kind;
  }

  async renameKind(kindId: string, name: string, actor: string): Promise<ClearanceKind> {
    const kind = this.requireKind(kindId);
    this.requireFreeKindName(name, kindId);
    kind.name = name;
    await this.kindStore.put(kind.id, kind);
    this.changed("clearance.kind_renamed", actor, { kindId });
    return kind;
  }

  async removeKind(kindId: string, actor: string): Promise<void> {
    this.requireKind(kindId);
    const own = this.levels.filter((level) => level.kindId === kindId);
    if (own.some((level) => this.isInUse(level.id))) {
      throw new HttpError(400, "invalid_command", "Levels of this kind are granted or required somewhere, remove that first");
    }
    for (const level of own) await this.levelStore.delete(level.id);
    this.levels = this.levels.filter((level) => level.kindId !== kindId);
    this.kinds = this.kinds.filter((kind) => kind.id !== kindId);
    await this.kindStore.delete(kindId);
    this.changed("clearance.kind_removed", actor, { kindId });
  }

  /** Adds a kind named after the preset, with its levels. */
  async applyPreset(presetId: string, actor: string): Promise<ClearanceKind> {
    const preset = CLEARANCE_PRESETS.find((candidate) => candidate.id === presetId);
    if (!preset) throw new HttpError(404, "not_found", `Unknown preset "${presetId}"`);
    const kind = await this.addKind(preset.name, actor);
    for (const level of preset.levels) await this.addLevel({ ...level, kindId: kind.id }, actor);
    return kind;
  }

  async addLevel(request: ClearanceLevelRequest, actor: string): Promise<ClearanceLevel> {
    this.requireKind(request.kindId);
    if (this.levels.filter((level) => level.kindId === request.kindId).length >= MAX_LEVELS_PER_KIND) {
      throw new HttpError(400, "invalid_command", `A kind has at most ${MAX_LEVELS_PER_KIND} levels`);
    }
    this.requireFreeCode(request);
    const level = { ...request, id: `lvl-${randomBytes(6).toString("hex")}` };
    this.levels.push(level);
    await this.levelStore.put(level.id, level);
    this.changed("clearance.level_added", actor, { levelId: level.id });
    return level;
  }

  async updateLevel(levelId: string, request: ClearanceLevelRequest, actor: string): Promise<ClearanceLevel> {
    const level = this.requireLevel(levelId);
    if (request.kindId !== level.kindId) throw new HttpError(400, "invalid_command", "A level stays in its kind");
    this.requireFreeCode(request, levelId);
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

  async grant(request: ClearanceGrantRequest, actor: string): Promise<ClearanceGrant> {
    if (this.grants.length >= MAX_GRANTS) throw new HttpError(400, "invalid_command", "Too many grants");
    const { kindId } = this.requireLevel(request.levelId);
    this.requireSubject(request);
    if (request.siteId && !this.unitOfKind(request.siteId, "site")) throw new HttpError(400, "invalid_command", "Unknown site");
    const same = this.grants.find((g) =>
      g.subject === request.subject && g.subjectId === request.subjectId && g.siteId === request.siteId
      && this.levels.find((level) => level.id === g.levelId)?.kindId === kindId);
    if (same) throw new HttpError(400, "invalid_command", "There is already a level of this kind for this one there, remove it first");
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

  /** The highest level of a kind reaching the holder at a site, or intersite when no site is given. */
  private highest({ role, person, apiKeyId }: Holder, kindId: string, siteId: string | undefined): ClearanceLevel | undefined {
    const departments = new Set(person?.departmentIds);
    const ownSites = new Set(this.context.units().filter((u) => departments.has(u.id)).map((u) => u.parentId));
    const reaches = (grant: ClearanceGrant): boolean => {
      if (grant.siteId && grant.siteId !== siteId) return false;
      switch (grant.subject) {
        case "role": return grant.subjectId === role;
        case "person": return grant.subjectId === person?.id;
        case "api_key": return grant.subjectId === apiKeyId;
        case "department": return departments.has(grant.subjectId);
        case "site": return ownSites.has(grant.subjectId);
      }
    };
    return this.grants
      .filter(reaches)
      .flatMap((grant) => this.levels.find((level) => level.id === grant.levelId && level.kindId === kindId) ?? [])
      .sort((a, b) => b.rank - a.rank)[0];
  }

  private isInUse(levelId: string): boolean {
    return this.grants.some((grant) => grant.levelId === levelId) || this.context.units().some((unit) => unit.requiredLevelIds?.includes(levelId));
  }

  private requireSubject({ subject, subjectId }: ClearanceGrantRequest): void {
    if (subject === "role") {
      // Admins see everything: there is nothing to give them, and nothing to take away.
      if (subjectId !== "viewer" && subjectId !== "operator") {
        throw new HttpError(400, "invalid_command", "Only the viewer and operator groups take a level, admins see everything");
      }
    } else if (subject === "api_key") {
      if (!this.context.apiKeyExists(subjectId)) throw new HttpError(400, "invalid_command", "Unknown API key");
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

  /** Codes only have to differ within their kind: several scales end in "DIR". */
  private requireFreeCode({ kindId, code }: ClearanceLevelRequest, ownId?: string): void {
    const isTaken = this.levels.some((level) => level.id !== ownId && level.kindId === kindId && level.code.toLowerCase() === code.toLowerCase());
    if (isTaken) throw new HttpError(400, "invalid_command", `This kind already has a level "${code}"`);
  }

  private requireKind(kindId: string): ClearanceKind {
    const kind = this.kinds.find((candidate) => candidate.id === kindId);
    if (!kind) throw new HttpError(404, "not_found", `Unknown clearance kind "${kindId}"`);
    return kind;
  }

  private requireFreeKindName(name: string, ownId?: string): void {
    if (this.kinds.some((kind) => kind.id !== ownId && kind.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(400, "invalid_command", `There is already a kind called "${name}"`);
    }
  }

  private async adoptLevelsWithoutKind(): Promise<void> {
    const loose = this.levels.filter((level) => !level.kindId);
    if (loose.length === 0) return;
    const kind = this.kinds.find((candidate) => candidate.name === DEFAULT_KIND_NAME) ?? (await this.addKind(DEFAULT_KIND_NAME, "migration"));
    for (const level of loose) {
      level.kindId = kind.id;
      await this.levelStore.put(level.id, level);
    }
  }

  private changed(event: string, actor: string, fields: Record<string, unknown>): void {
    log(event, { actor, ...fields });
    this.context.onChanged();
  }
}
