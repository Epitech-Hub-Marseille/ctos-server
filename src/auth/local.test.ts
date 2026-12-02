import { describe, expect, it } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { LocalAccounts, parseLocalUsers, type LocalAccount } from "./local.js";

const NEW_PASSWORD = "a-much-better-password";

async function newAccounts(spec = "alice:operator") {
  const collection = new MemoryDatabase().collection<LocalAccount>("accounts");
  const accounts = new LocalAccounts(collection);
  const [alice] = await accounts.synchronize(parseLocalUsers(spec));
  return { accounts, collection, temporary: alice!.password };
}

describe("parseLocalUsers", () => {
  it("reads_several_users", () => {
    expect(parseLocalUsers("alice:admin, bob:viewer")).toEqual([{ username: "alice", role: "admin" }, { username: "bob", role: "viewer" }]);
  });
  it("rejects_a_password_in_the_setting", () => {
    expect(() => parseLocalUsers("alice:admin:secret-password")).toThrow(/name:role only/);
  });
  it("rejects_an_unknown_role", () => {
    expect(() => parseLocalUsers("alice:root")).toThrow(/role/);
  });
  it("rejects_a_duplicate_username", () => {
    expect(() => parseLocalUsers("a:admin,A:viewer")).toThrow(/twice/);
  });
  it("accepts_an_empty_setting_as_no_users", () => {
    expect(parseLocalUsers("")).toEqual([]);
  });
});

describe("LocalAccounts", () => {
  it("never_stores_the_temporary_password_itself", async () => {
    const { collection, temporary } = await newAccounts();
    expect(JSON.stringify(await collection.all())).not.toContain(temporary);
  });

  it("requires_a_new_password_at_the_first_sign_in", async () => {
    const { accounts, temporary } = await newAccounts();
    await expect(accounts.authenticate("alice", temporary)).rejects.toMatchObject({ code: "password_change_required" });
  });

  it("signs_in_with_the_chosen_password_and_forgets_the_temporary_one", async () => {
    const { accounts, temporary } = await newAccounts();
    await accounts.changePassword("alice", temporary, NEW_PASSWORD);
    await expect(accounts.authenticate("ALICE", NEW_PASSWORD)).resolves.toMatchObject({ username: "alice", role: "operator" });
    await expect(accounts.authenticate("alice", temporary)).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("refuses_a_short_or_unchanged_new_password", async () => {
    const { accounts, temporary } = await newAccounts();
    await expect(accounts.changePassword("alice", temporary, "short")).rejects.toThrow(/12 to 256/);
    await expect(accounts.changePassword("alice", temporary, temporary)).rejects.toThrow(/differ/);
  });

  it("answers_an_unknown_user_like_a_wrong_password", async () => {
    const { accounts, temporary } = await newAccounts();
    await expect(accounts.authenticate("nobody", temporary)).rejects.toThrow(/Wrong username or password/);
  });

  it("keeps_the_password_and_applies_the_new_role_on_restart", async () => {
    const { accounts, temporary } = await newAccounts();
    await accounts.changePassword("alice", temporary, NEW_PASSWORD);
    expect(await accounts.synchronize(parseLocalUsers("alice:viewer"))).toEqual([]);
    await expect(accounts.authenticate("alice", NEW_PASSWORD)).resolves.toMatchObject({ role: "viewer" });
  });

  it("removes_an_account_that_is_no_longer_listed", async () => {
    const { accounts, temporary } = await newAccounts();
    await accounts.synchronize([]);
    await expect(accounts.authenticate("alice", temporary)).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("issues_a_new_temporary_password_on_reset", async () => {
    const { accounts, temporary } = await newAccounts();
    await accounts.changePassword("alice", temporary, NEW_PASSWORD);
    const { password } = await accounts.resetPassword("alice");
    await expect(accounts.authenticate("alice", NEW_PASSWORD)).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(accounts.authenticate("alice", password)).rejects.toMatchObject({ code: "password_change_required" });
  });
});
