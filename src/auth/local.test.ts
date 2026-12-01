import { describe, expect, it } from "vitest";
import { LocalAuthenticator, parseLocalUsers } from "./local.js";

describe("parseLocalUsers", () => {
  it("reads_several_users_and_allows_colons_in_the_password", () => {
    const users = parseLocalUsers("alice:admin:pass:with:colons, bob:viewer:long-enough-pw");
    expect(users.map((u) => [u.username, u.role])).toEqual([["alice", "admin"], ["bob", "viewer"]]);
  });
  it("rejects_a_short_password", () => {
    expect(() => parseLocalUsers("alice:admin:short")).toThrow(/at least 8/);
  });
  it("rejects_an_unknown_role", () => {
    expect(() => parseLocalUsers("alice:root:long-enough-pw")).toThrow(/role/);
  });
  it("rejects_a_duplicate_username", () => {
    expect(() => parseLocalUsers("a:admin:long-enough-pw,A:viewer:long-enough-pw")).toThrow(/twice/);
  });
  it("accepts_an_empty_setting_as_no_users", () => {
    expect(parseLocalUsers("")).toEqual([]);
  });
});

describe("LocalAuthenticator", () => {
  const authenticator = new LocalAuthenticator(parseLocalUsers("alice:operator:correct-horse"));

  it("signs_in_with_the_right_password_ignoring_username_case", () => {
    expect(authenticator.authenticate("ALICE", "correct-horse")).toMatchObject({ username: "alice", role: "operator", provider: "local" });
  });
  it("refuses_a_wrong_password", () => {
    expect(() => authenticator.authenticate("alice", "wrong")).toThrow(/Wrong username or password/);
  });
  it("answers_an_unknown_user_the_same_way", () => {
    expect(() => authenticator.authenticate("nobody", "correct-horse")).toThrow(/Wrong username or password/);
  });
});
