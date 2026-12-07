import type { SessionUser } from "@ctos/contract";
import { Client } from "ldapts";
import type { LdapConfig, RoleGroups } from "../config.js";
import { log } from "../log.js";
import type { SeenAccount } from "../people/accountDirectory.js";
import { HttpError } from "./errors.js";
import { roleForGroups } from "./roles.js";

const MAX_CREDENTIAL_LENGTH = 256;
const LDAP_TIMEOUT_MS = 8000;

/** RFC 4515 escaping for a value placed inside a search filter. Stops filter injection such as "*)(uid=*". */
export function escapeFilterValue(value: string): string {
  return value.replace(/[\\*()\0]/g, (char) => `\\${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function fillTemplate(template: string, placeholder: string, value: string): string {
  return template.replaceAll(placeholder, escapeFilterValue(value));
}

type Entry = Record<string, unknown> & { dn: string };

const asStrings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined ? [] : [value]).map(String);

/** Sign in against LDAP or Active Directory. */
export class LdapAuthenticator {
  constructor(
    private readonly config: LdapConfig,
    /** Read at every sign-in, so changes to the authorized groups apply without a restart. */
    private readonly groups: () => RoleGroups,
    /** Replaceable in tests. */
    private readonly createClient: () => Client = () =>
      new Client({
        url: config.url,
        timeout: LDAP_TIMEOUT_MS,
        connectTimeout: LDAP_TIMEOUT_MS,
        // TLS options on a plain ldap:// URL make the client attempt TLS and the connection drops.
        ...(config.url.startsWith("ldaps://") ? { tlsOptions: { rejectUnauthorized: config.rejectUnauthorized } } : {}),
      }),
    private readonly observe: (account: SeenAccount) => void = () => undefined,
  ) {}

  async authenticate(username: string, password: string): Promise<SessionUser> {
    // An empty password makes many servers treat the bind as anonymous and succeed. Never let that through.
    if (!username || !password || username.length > MAX_CREDENTIAL_LENGTH || password.length > MAX_CREDENTIAL_LENGTH) {
      throw invalidCredentials();
    }

    const entry = await this.findUser(username);
    if (!entry) throw invalidCredentials();
    await this.verifyPassword(entry.dn, password);

    const memberOf = await this.findGroups(entry.dn);
    const role = roleForGroups(this.groups(), memberOf);
    if (!role) throw new HttpError(403, "forbidden", "Your account is not a member of any ctOS group");

    const displayName = asStrings(entry[this.config.displayNameAttribute])[0] ?? asStrings(entry.cn)[0] ?? username;
    const email = asStrings(entry.mail)[0]?.toLowerCase();
    this.observe({ email, username, provider: "ldap", role, memberOf });
    return { username, displayName, role, provider: "ldap", ...(email ? { email } : {}) };
  }

  private async findUser(username: string): Promise<Entry | null> {
    return this.withServiceBind(async (client) => {
      const filter = fillTemplate(this.config.userFilter, "{username}", username);
      const { searchEntries } = await client.search(this.config.userBaseDn, {
        scope: "sub",
        filter,
        attributes: ["dn", "cn", "mail", this.config.displayNameAttribute],
        sizeLimit: 2,
      });
      // Zero matches or an ambiguous filter both fail the same way, the caller learns nothing.
      return searchEntries.length === 1 ? (searchEntries[0] as Entry) : null;
    });
  }

  private async verifyPassword(userDn: string, password: string): Promise<void> {
    const client = this.createClient();
    try {
      await client.bind(userDn, password);
    } catch {
      throw invalidCredentials();
    } finally {
      await client.unbind().catch(() => undefined);
    }
  }

  private async findGroups(userDn: string): Promise<string[]> {
    return this.withServiceBind(async (client) => {
      const filter = fillTemplate(this.config.groupFilter, "{dn}", userDn);
      const { searchEntries } = await client.search(this.config.groupBaseDn, {
        scope: "sub",
        filter,
        attributes: ["dn", "cn"],
      });
      return searchEntries.flatMap((group) => [group.dn, ...asStrings(group.cn)]);
    });
  }

  private async withServiceBind<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const client = this.createClient();
    try {
      await client.bind(this.config.bindDn, this.config.bindPassword);
      return await work(client);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // Directory down, bad service account, bad base DN. The user cannot fix it, so the cause goes to the log only.
      log("ldap.error", { url: this.config.url, bindDn: this.config.bindDn, cause: error instanceof Error ? error.message : String(error) });
      throw new HttpError(503, "auth_unavailable", "The directory is unavailable, try again later or contact an administrator");
    } finally {
      await client.unbind().catch(() => undefined);
    }
  }
}

function invalidCredentials(): HttpError {
  return new HttpError(401, "invalid_credentials", "Wrong username or password");
}
