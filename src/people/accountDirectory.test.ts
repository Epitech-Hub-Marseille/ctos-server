import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { AccountDirectory } from "./accountDirectory.js";

const groups = { list: () => [{ id: "g1", provider: "entra" as const, group: "ABC", role: "operator" as const, label: "Hub staff" }] };
const seen = { email: "Camille@Example.org", username: "camille", provider: "entra" as const, role: "operator" as const, memberOf: ["abc", "unrelated"] };

describe("AccountDirectory", () => {
  it("finds_an_account_by_address_whatever_its_case_and_keeps_only_authorized_group_labels", async () => {
    const directory = await AccountDirectory.load(new MemoryDatabase(), groups);
    await directory.record(seen);
    expect(directory.find("camille@example.org")).toMatchObject({ role: "operator", groups: ["Hub staff"] });
  });

  it("ignores_a_sign_in_without_an_address", async () => {
    const database = new MemoryDatabase();
    const directory = await AccountDirectory.load(database, groups);
    await directory.record({ ...seen, email: "camille" });
    expect(await database.collection("directory").all()).toEqual([]);
  });
});
