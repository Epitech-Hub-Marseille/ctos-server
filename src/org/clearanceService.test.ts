import type { OrgUnit, SessionUser } from "@ctos/contract";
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
  const context = { units: () => units, personByEmail: (email?: string) => (email === "ada@x.org" ? person : undefined), onChanged: () => undefined };
  const clearance = await ClearanceService.load(new MemoryDatabase(), context);
  const [low, mid, high] = await clearance.applyPreset("corporate", "root");
  const locked = (levelId: string, id = "mrs") => ({ ...units.find((u) => u.id === id)!, requiredLevelId: levelId });
  return { clearance, low: low!, mid: mid!, high: high!, locked };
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
    await expect(clearance.applyPreset("nato", "root")).rejects.toThrow(/in use/);
  });
});
