import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { PeopleService } from "./peopleService.js";

describe("profiles of an earlier version", () => {
  it("turns_department_names_into_departments_once", async () => {
    const database = new MemoryDatabase();
    await database.collection("people").put("p", { id: "p", name: "Ada", role: "normal", status: "profile", createdBy: "a", createdAt: "", deviceIds: [], departments: ["Hub"] });
    const created: string[] = [];
    const departments = {
      isDepartment: () => true,
      departmentLabel: () => "Hub",
      isOpenDepartment: () => true,
      ensureDepartment: async (name: string) => { created.push(name); return "org-hub"; },
    };
    const load = () => PeopleService.load(database, { onDeviceReady: () => undefined } as never, { isRecognising: false } as never, { find: () => undefined }, departments);
    expect((await load()).list()[0]).toMatchObject({ departmentIds: ["org-hub"], departments: ["Hub"], projects: [], links: [] });
    await load();
    expect(created).toEqual(["Hub"]);
  });
});
