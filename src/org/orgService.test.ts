import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { OrgService } from "./orgService.js";

const followers = {
  onProject: async () => undefined,
  onDepartmentDeleted: async () => undefined,
  onSiteDeleted: async () => undefined,
  onChanged: () => undefined,
};

describe("OrgService", () => {
  it("keeps_a_unit_locked_when_it_was_stored_with_a_single_required_level", async () => {
    const database = new MemoryDatabase();
    await database.collection("org_units").put("s", { id: "s", kind: "site", name: "Vault", requiredLevelId: "lvl-1" });
    const org = await OrgService.load(database, followers);
    expect(org.list()).toEqual([{ id: "s", kind: "site", name: "Vault", requiredLevelIds: ["lvl-1"] }]);
  });
});
