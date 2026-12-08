import type { OrgUnit, Person, SessionUser } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { ClearanceService } from "./clearanceService.js";

const units: OrgUnit[] = [
  { id: "mrs", kind: "site", name: "Marseille" },
  { id: "nce", kind: "site", name: "Nice" },
  { id: "sec", kind: "department", name: "Security", parentId: "mrs" },
];
const person = { id: "ada", departmentIds: ["sec"] };
const user = (role: SessionUser["role"], email?: string): SessionUser => ({ username: role, displayName: role, role, provider: "local", email });

async function setUp() {
  const context = { units: () => units, personByEmail: (email?: string) => (email === "ada@x.org" ? person : undefined), apiKeyExists: (id: string) => id === "key-1", onChanged: () => undefined };
  const clearance = await ClearanceService.load(new MemoryDatabase(), context);
  const kind = await clearance.applyPreset("corporate", "root");
  const [low, mid, high] = clearance.scheme().levels;
  const locked = (levelId: string, id = "mrs") => ({ ...units.find((u) => u.id === id)!, requiredLevelIds: [levelId] });
  return { clearance, kind, low: low!, mid: mid!, high: high!, locked };
}

describe("ClearanceService", () => {
  it("keeps_a_locked_site_closed_without_a_grant_but_never_to_an_admin", async () => {
    const { clearance, low, locked } = await setUp();
    expect(clearance.canView(user("operator"), locked(low.id))).toBe(false);
    expect(clearance.canView(user("admin"), locked(low.id))).toBe(true);
  });

  it("counts_a_group_grant_everywhere_and_a_higher_level_covers_lower_ones", async () => {
    const { clearance, low, mid, high, locked } = await setUp();
    await clearance.grant({ levelId: mid.id, subject: "role", subjectId: "operator" }, "root");
    expect(clearance.canView(user("operator"), locked(low.id, "nce"))).toBe(true);
    expect(clearance.canView(user("operator"), locked(high.id, "nce"))).toBe(false);
  });

  it("counts_a_department_grant_only_at_the_site_it_names", async () => {
    const { clearance, high, locked } = await setUp();
    await clearance.grant({ levelId: high.id, subject: "department", subjectId: "sec", siteId: "mrs" }, "root");
    expect(clearance.canView(user("operator", "ada@x.org"), locked(high.id, "mrs"))).toBe(true);
    expect(clearance.canView(user("operator", "ada@x.org"), locked(high.id, "nce"))).toBe(false);
    expect(clearance.canView(user("operator", "other@x.org"), locked(high.id, "mrs"))).toBe(false);
  });

  it("opens_a_locked_site_to_the_api_key_it_is_granted_to_and_to_no_other_key", async () => {
    const { clearance, mid, locked } = await setUp();
    await clearance.grant({ levelId: mid.id, subject: "api_key", subjectId: "key-1" }, "root");
    const key = (id: string): SessionUser => ({ ...user("operator"), apiKeyId: id });
    expect(clearance.canView(key("key-1"), locked(mid.id))).toBe(true);
    expect(clearance.canView(key("key-2"), locked(mid.id))).toBe(false);
    expect(clearance.canView(user("operator"), locked(mid.id))).toBe(false);
  });

  it("refuses_to_grant_to_an_api_key_that_does_not_exist", async () => {
    const { clearance, low } = await setUp();
    await expect(clearance.grant({ levelId: low.id, subject: "api_key", subjectId: "gone" }, "root")).rejects.toThrow(/Unknown API key/);
  });

  it("reports_intersite_first_then_the_sites_where_it_is_higher", async () => {
    const { clearance, low, high } = await setUp();
    await clearance.grant({ levelId: low.id, subject: "person", subjectId: "ada" }, "root");
    await clearance.grant({ levelId: high.id, subject: "site", subjectId: "mrs", siteId: "mrs" }, "root");
    expect(clearance.clearancesOf(person, undefined).map((c) => [c.site, c.code])).toEqual([[undefined, "PUB"], ["Marseille", "CON"]]);
  });

  it("refuses_to_grant_to_admins_or_to_delete_a_level_in_use", async () => {
    const { clearance, low } = await setUp();
    await expect(clearance.grant({ levelId: low.id, subject: "role", subjectId: "admin" }, "root")).rejects.toThrow(/admins see everything/);
    await clearance.grant({ levelId: low.id, subject: "role", subjectId: "viewer" }, "root");
    await expect(clearance.removeLevel(low.id, "root")).rejects.toThrow(/granted or required/);
  });

  it("keeps_kinds_apart_even_when_the_rank_would_be_enough", async () => {
    const { clearance, low, locked } = await setUp();
    const hub = await clearance.applyPreset("epitech-hub", "root");
    const director = clearance.scheme().levels.find((level) => level.kindId === hub.id && level.code === "DIR")!;
    await clearance.grant({ levelId: director.id, subject: "role", subjectId: "operator" }, "root");
    expect(clearance.canView(user("operator"), locked(low.id))).toBe(false);
    await clearance.grant({ levelId: low.id, subject: "role", subjectId: "operator" }, "root");
    expect(clearance.canView(user("operator"), locked(low.id))).toBe(true);
    expect(clearance.clearancesOf({ id: "x", departmentIds: [] }, "operator").map((c) => [c.kind, c.code])).toEqual([["Corporate (ISO 27001 style)", "PUB"], ["Epitech Hub", "DIR"]]);
  });

  it("opens_to_anyone_meeting_one_of_several_required_levels", async () => {
    const { clearance, high, locked } = await setUp();
    const hub = await clearance.applyPreset("epitech-hub", "root");
    const manager = clearance.scheme().levels.find((level) => level.kindId === hub.id && level.code === "RESP")!;
    const vault = { ...locked(high.id), requiredLevelIds: [high.id, manager.id] };
    expect(clearance.canView(user("operator"), vault)).toBe(false);
    await clearance.grant({ levelId: manager.id, subject: "role", subjectId: "operator" }, "root");
    expect(clearance.canView(user("operator"), vault)).toBe(true);
  });

  it("opens_only_to_someone_meeting_every_level_when_all_are_asked", async () => {
    const { clearance, high, locked } = await setUp();
    const hub = await clearance.applyPreset("epitech-hub", "root");
    const manager = clearance.scheme().levels.find((level) => level.kindId === hub.id && level.code === "RESP")!;
    const vault: OrgUnit = { ...locked(high.id), requiredLevelIds: [high.id, manager.id], requiredLevelMatch: "all" };
    await clearance.grant({ levelId: manager.id, subject: "role", subjectId: "operator" }, "root");
    expect(clearance.canView(user("operator"), vault)).toBe(false);
    await clearance.grant({ levelId: high.id, subject: "role", subjectId: "operator" }, "root");
    expect(clearance.canView(user("operator"), vault)).toBe(true);
  });

  it("replaces_locked_names_where_profiles_repeat_them", async () => {
    const { clearance, low } = await setUp();
    units.push({ id: "prj", kind: "project", name: "Black Box", requiredLevelIds: [low.id] });
    const profile = { departmentIds: ["sec"], departments: ["Security (Marseille)"], projects: ["black box", "Website"] } as Person;
    const [seen] = clearance.redactPeople(user("operator"), [profile]);
    units.pop();
    expect(seen).toMatchObject({ departments: ["Security (Marseille)"], projects: ["Restricted", "Website"] });
  });

  it("passes_a_regions_requirement_down_until_a_unit_overrides_it", async () => {
    const { clearance, low, high } = await setUp();
    const region: OrgUnit = { id: "south", kind: "region", name: "South", requiredLevelIds: [high.id] };
    const site: OrgUnit = { id: "tln", kind: "site", name: "Toulon", parentId: "south" };
    const room: OrgUnit = { id: "lab", kind: "department", name: "Lab", parentId: "tln" };
    units.push(region, site, room);
    await clearance.grant({ levelId: low.id, subject: "role", subjectId: "operator" }, "root");
    const sees = () => [site, room].map((unit) => clearance.canView(user("operator"), unit));
    expect(sees()).toEqual([false, false]);
    site.requiredLevelIds = [low.id];
    expect(sees()).toEqual([true, true]);
    site.requiredLevelIds = [];
    room.isOpenToAll = true;
    expect(sees()).toEqual([false, true]);
    units.splice(-3);
  });

  it("hides_who_works_only_in_locked_departments_except_from_themselves", async () => {
    const { clearance, low } = await setUp();
    units.push({ id: "vault", kind: "department", name: "Vault", requiredLevelIds: [low.id] });
    const member = (id: string, departmentIds: string[]) =>
      ({ id, name: id, email: `${id}@x.org`, departmentIds, departments: departmentIds, projects: [] }) as unknown as Person;
    const people = [member("hidden", ["vault"]), member("also-open", ["vault", "sec"]), member("me", ["vault"])];
    const seen = clearance.redactPeople(user("operator", "me@x.org"), people);
    units.pop();
    expect(seen.map((person) => person.name).sort()).toEqual(["Restricted", "also-open", "me"]);
    expect(JSON.stringify(seen.find((person) => person.restricted))).not.toContain("@x.org");
  });

  it("refuses_two_required_levels_of_one_kind", async () => {
    const { clearance, low, high } = await setUp();
    expect(() => clearance.checkRequirement([low.id, high.id])).toThrow(/at most one level/);
  });

  it("allows_the_same_code_in_two_kinds_but_not_twice_in_one", async () => {
    const { clearance } = await setUp();
    await clearance.applyPreset("epitech-hub", "root");
    const pedagogy = await clearance.applyPreset("epitech-pedagogie", "root");
    await expect(clearance.addLevel({ kindId: pedagogy.id, code: "dir", name: "x", color: "#000000", rank: 9 }, "root")).rejects.toThrow(/already has a level/);
  });

  it("puts_levels_stored_before_kinds_into_General", async () => {
    const database = new MemoryDatabase();
    await database.collection("clearance_levels").put("l", { id: "l", code: "1", name: "One", color: "#000000", rank: 0 });
    const clearance = await ClearanceService.load(database, { units: () => [], personByEmail: () => undefined, apiKeyExists: () => false, onChanged: () => undefined });
    expect(clearance.scheme().kinds.map((kind) => kind.name)).toEqual(["General"]);
    expect(clearance.scheme().levels[0]!.kindId).toBe(clearance.scheme().kinds[0]!.id);
  });
});
