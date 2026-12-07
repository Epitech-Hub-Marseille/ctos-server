import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import type { EntraConfig, LdapConfig, RoleGroups } from "../config.js";
import { EntraAuthenticator } from "./entra.js";
import { FailureTracker } from "./failureTracker.js";
import { escapeFilterValue, LdapAuthenticator } from "./ldap.js";
import { roleForGroups } from "./roles.js";
import { SessionService } from "./session.js";
import { TicketStore } from "./tickets.js";

const groups: RoleGroups = { admin: ["ctos-admins"], operator: ["CN=ctos-operators,DC=corp"], viewer: ["ctos-viewers"] };

describe("roleForGroups", () => {
  it("matches_a_group_by_common_name", () => {
    expect(roleForGroups(groups, ["CN=ctos-admins,OU=Groups,DC=corp,DC=local"])).toBe("admin");
  });
  it("matches_a_full_dn_case_insensitively", () => {
    expect(roleForGroups(groups, ["cn=CTOS-Operators,dc=corp"])).toBe("operator");
  });
  it("gives_the_highest_role_when_in_several_groups", () => {
    expect(roleForGroups(groups, ["ctos-viewers", "ctos-admins"])).toBe("admin");
  });
  it("returns_null_when_in_no_configured_group", () => {
    expect(roleForGroups(groups, ["other-group"])).toBeNull();
  });
});

describe("escapeFilterValue", () => {
  it("escapes_filter_metacharacters", () => {
    expect(escapeFilterValue("a*(b)\\c")).toBe("a\\2a\\28b\\29\\5cc");
  });
  it("neutralises_an_injection_attempt", () => {
    expect(escapeFilterValue("*)(uid=*")).not.toMatch(/[()*]/);
  });
});

const ldapConfig: LdapConfig = {
  url: "ldap://x", name: "Directory", bindDn: "cn=svc", bindPassword: "svc", userBaseDn: "dc=corp",
  userFilter: "(sAMAccountName={username})", groupBaseDn: "dc=corp", groupFilter: "(member={dn})",
  displayNameAttribute: "displayName", rejectUnauthorized: true,
};

/** Fake directory: records every search filter and answers from a small in-memory table. */
function fakeDirectory(options: { password?: string; userGroups?: string[]; down?: boolean } = {}) {
  const filters: string[] = [];
  const createClient = () => {
    let boundAs = "";
    return {
      async bind(dn: string, password: string) {
        if (options.down) throw new Error("connect ECONNREFUSED");
        const isService = dn === "cn=svc" && password === "svc";
        const isUser = dn === "cn=alice,dc=corp" && password === (options.password ?? "secret");
        if (!isService && !isUser) throw new Error("invalid credentials");
        boundAs = dn;
      },
      async search(_base: string, request: { filter: string }) {
        filters.push(request.filter);
        if (request.filter.startsWith("(sAMAccountName=")) {
          return { searchEntries: request.filter === "(sAMAccountName=alice)" ? [{ dn: "cn=alice,dc=corp", displayName: "Alice Martin" }] : [] };
        }
        return { searchEntries: (options.userGroups ?? ["ctos-operators"]).map((cn) => ({ dn: `cn=${cn},dc=corp`, cn })) };
      },
      async unbind() { void boundAs; },
    };
  };
  return { filters, createClient: createClient as never };
}

describe("LdapAuthenticator", () => {
  it("signs_in_a_member_of_a_configured_group", async () => {
    const { createClient } = fakeDirectory();
    const user = await new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("alice", "secret");
    expect(user).toEqual({ username: "alice", displayName: "Alice Martin", role: "operator", provider: "ldap" });
  });

  it("rejects_a_wrong_password", async () => {
    const { createClient } = fakeDirectory();
    await expect(new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("alice", "nope")).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("rejects_an_empty_password_without_asking_the_directory", async () => {
    const { createClient, filters } = fakeDirectory();
    await expect(new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("alice", "")).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(filters).toHaveLength(0);
  });

  it("answers_unknown_user_like_a_wrong_password", async () => {
    const { createClient } = fakeDirectory();
    await expect(new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("mallory", "x")).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("refuses_a_user_in_no_configured_group", async () => {
    const { createClient } = fakeDirectory({ userGroups: ["unrelated"] });
    await expect(new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("alice", "secret")).rejects.toMatchObject({ status: 403 });
  });

  it("reports_an_unreachable_directory_as_unavailable", async () => {
    const { createClient } = fakeDirectory({ down: true });
    await expect(new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("alice", "secret")).rejects.toMatchObject({ code: "auth_unavailable" });
  });

  it("escapes_the_username_in_the_search_filter", async () => {
    const { createClient, filters } = fakeDirectory();
    await new LdapAuthenticator(ldapConfig, () => groups, createClient).authenticate("*)(uid=*", "x").catch(() => undefined);
    expect(filters[0]).toBe("(sAMAccountName=\\2a\\29\\28uid=\\2a)");
  });
});

describe("EntraAuthenticator", () => {
  const config: EntraConfig = { tenantId: "tenant-1", clientId: "client-1", clientSecret: "s", redirectUri: "http://localhost/cb", name: "Entra" };
  const entraGroups: RoleGroups = { admin: ["group-admin"], operator: ["group-op"], viewer: [] };

  async function tokenWith(claims: Record<string, unknown>, overrides: { issuer?: string; audience?: string; expires?: string } = {}) {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwt = await new SignJWT({ tid: "tenant-1", nonce: "n1", name: "Bob", preferred_username: "bob@corp.com", ...claims })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(overrides.issuer ?? "https://login.microsoftonline.com/tenant-1/v2.0")
      .setAudience(overrides.audience ?? "client-1")
      .setIssuedAt()
      .setExpirationTime(overrides.expires ?? "5m")
      .sign(privateKey);
    return { jwt, authenticator: new EntraAuthenticator(config, () => entraGroups, { keys: publicKey }) };
  }

  it("accepts_a_valid_token_and_maps_the_group_to_a_role", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["group-op"] });
    expect(await authenticator.userFromIdToken(jwt, "n1")).toEqual({ username: "bob@corp.com", displayName: "Bob", role: "operator", provider: "entra", email: "bob@corp.com" });
  });

  it("maps_a_built_in_app_role_without_any_configured_group", async () => {
    const { jwt, authenticator } = await tokenWith({ roles: ["ctos-admin"] });
    expect((await authenticator.userFromIdToken(jwt, "n1")).role).toBe("admin");
  });

  it("rejects_a_token_for_another_audience", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["group-op"] }, { audience: "other-app" });
    await expect(authenticator.userFromIdToken(jwt, "n1")).rejects.toMatchObject({ status: 401 });
  });

  it("rejects_a_token_from_another_tenant", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["group-op"] }, { issuer: "https://login.microsoftonline.com/evil/v2.0" });
    await expect(authenticator.userFromIdToken(jwt, "n1")).rejects.toMatchObject({ status: 401 });
  });

  it("rejects_a_replayed_token_with_the_wrong_nonce", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["group-op"] });
    await expect(authenticator.userFromIdToken(jwt, "another-nonce")).rejects.toMatchObject({ status: 401 });
  });

  it("rejects_an_expired_token", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["group-op"] }, { expires: "-1m" });
    await expect(authenticator.userFromIdToken(jwt, "n1")).rejects.toMatchObject({ status: 401 });
  });

  it("refuses_a_user_in_no_configured_group", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["something-else"] });
    await expect(authenticator.userFromIdToken(jwt, "n1")).rejects.toMatchObject({ status: 403 });
  });

  it("explains_the_group_overage_case", async () => {
    const { jwt, authenticator } = await tokenWith({ _claim_names: { groups: "src1" } });
    await expect(authenticator.userFromIdToken(jwt, "n1")).rejects.toThrow(/too many groups/);
  });

  it("gives_the_highest_of_the_app_role_and_the_group_role", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["group-op"], roles: ["ctos-admin"] });
    await expect(authenticator.userFromIdToken(jwt, "n1")).resolves.toMatchObject({ role: "admin" });
  });

  it("does_not_treat_an_app_role_value_listed_as_a_group_as_a_role", async () => {
    const { jwt, authenticator } = await tokenWith({ groups: ["ctos-admin"] });
    await expect(authenticator.userFromIdToken(jwt, "n1")).rejects.toMatchObject({ status: 403 });
  });

  it("accepts_an_app_role_even_when_the_group_list_overflows", async () => {
    const { jwt, authenticator } = await tokenWith({ _claim_names: { groups: "src1" }, roles: ["ctos-operator"] });
    await expect(authenticator.userFromIdToken(jwt, "n1")).resolves.toMatchObject({ role: "operator" });
  });

  it("builds_an_authorization_url_with_pkce_and_state", async () => {
    const { authenticator } = await tokenWith({});
    const url = new URL(authenticator.buildAuthorizationUrl());
    expect(url.pathname).toBe("/tenant-1/oauth2/v2.0/authorize");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBeTruthy();
  });

  it("refuses_a_callback_with_an_unknown_or_reused_state", async () => {
    const { authenticator } = await tokenWith({});
    await expect(authenticator.completeLogin("code", "never-issued")).rejects.toMatchObject({ status: 401 });
    const state = new URL(authenticator.buildAuthorizationUrl()).searchParams.get("state")!;
    await authenticator.completeLogin("code", state).catch(() => undefined); // fails at the token call, but consumes the state
    await expect(authenticator.completeLogin("code", state)).rejects.toThrow(/expired or was already used/);
  });
});

describe("SessionService", () => {
  const secret = "x".repeat(32);
  const user = { username: "alice", displayName: "Alice", role: "admin", provider: "ldap" } as const;

  it("round_trips_a_user", async () => {
    const sessions = new SessionService(secret, 1);
    expect(await sessions.verify((await sessions.issue(user)).token)).toEqual(user);
  });
  it("rejects_a_token_signed_with_another_secret", async () => {
    const token = (await new SessionService(secret, 1).issue(user)).token;
    expect(await new SessionService("y".repeat(32), 1).verify(token)).toBeNull();
  });
  it("rejects_garbage", async () => {
    expect(await new SessionService(secret, 1).verify("not.a.token")).toBeNull();
  });
});

describe("TicketStore", () => {
  const login = { token: "t", expiresAt: "", user: { username: "a", displayName: "A", role: "viewer", provider: "entra" } } as const;
  it("works_once", () => {
    const store = new TicketStore();
    const ticket = store.create(login);
    expect(store.redeem(ticket)).toEqual(login);
    expect(store.redeem(ticket)).toBeNull();
  });
  it("expires", () => {
    const store = new TicketStore();
    const ticket = store.create(login, 0);
    expect(store.redeem(ticket, 61_000)).toBeNull();
  });
});

describe("FailureTracker", () => {
  it("locks_after_five_failures_and_unlocks_later", () => {
    const tracker = new FailureTracker();
    for (let i = 0; i < 5; i++) tracker.recordFailure("Alice", 0);
    expect(tracker.isLocked("alice", 1000)).toBe(true);
    expect(tracker.isLocked("alice", 16 * 60 * 1000)).toBe(false);
  });
  it("forgets_failures_after_a_success", () => {
    const tracker = new FailureTracker();
    for (let i = 0; i < 5; i++) tracker.recordFailure("bob", 0);
    tracker.clear("bob");
    expect(tracker.isLocked("bob", 1)).toBe(false);
  });
});
