import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { GroupStore, resetGroups, type DefaultGroups } from "./groupStore.js";

const ADMINS = "aaaaaaaa-0000-0000-0000-000000000000";
const OPERATORS = "bbbbbbbb-0000-0000-0000-000000000000";
const LATE = "cccccccc-0000-0000-0000-000000000000";
const noGroups = { admin: [], operator: [], viewer: [] };
const defaults: DefaultGroups = { ldap: noGroups, entra: { admin: [ADMINS], operator: [OPERATORS], viewer: [] } };
const lateGroup: DefaultGroups = { ...defaults, entra: { ...noGroups, admin: [LATE] } };

describe("GroupStore", () => {
  it("writes_the_environment_defaults_on_first_startup", async () => {
    const store = await GroupStore.load(new MemoryDatabase(), defaults);
    expect(store.roleGroups("entra")).toEqual(defaults.entra);
    expect(store.roleGroups("ldap")).toEqual(noGroups);
  });

  it("keeps_the_stored_list_when_the_environment_changes_later", async () => {
    const database = new MemoryDatabase();
    await GroupStore.load(database, defaults);
    const restarted = await GroupStore.load(database, lateGroup);
    expect(restarted.roleGroups("entra")).toEqual(defaults.entra);
    expect(restarted.missingDefaults(lateGroup)).toEqual([`entra:${LATE}`]);
  });

  it("does_not_seed_again_after_every_group_was_removed", async () => {
    const database = new MemoryDatabase();
    const store = await GroupStore.load(database, defaults);
    for (const grant of store.list()) await store.remove(grant.id);
    expect((await GroupStore.load(database, defaults)).list()).toEqual([]);
  });

  it("seeds_again_after_a_reset", async () => {
    const database = new MemoryDatabase();
    await GroupStore.load(database, defaults);
    await resetGroups(database);
    expect((await GroupStore.load(database, lateGroup)).roleGroups("entra")).toEqual(lateGroup.entra);
  });

  it("gives_the_highest_role_to_a_group_listed_twice", async () => {
    const store = await GroupStore.load(new MemoryDatabase(), { ldap: noGroups, entra: { admin: [ADMINS], operator: [ADMINS.toUpperCase()], viewer: [] } });
    expect(store.list()).toMatchObject([{ group: ADMINS, role: "admin" }]);
  });

  it("refuses_an_entra_group_that_is_not_an_object_id", async () => {
    const store = await GroupStore.load(new MemoryDatabase(), defaults);
    await expect(store.add({ provider: "entra", group: "ctos-admin", role: "admin" })).rejects.toThrow(/object id/);
  });

  it("refuses_a_group_that_is_already_authorized", async () => {
    const store = await GroupStore.load(new MemoryDatabase(), defaults);
    await expect(store.add({ provider: "entra", group: OPERATORS.toUpperCase(), role: "admin" })).rejects.toThrow(/already authorized/);
  });
});
