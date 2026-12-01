import { z } from "zod";

/** Comma separated list from an environment variable, empty entries dropped. */
const list = z
  .string()
  .default("")
  .transform((value) => value.split(",").map((item) => item.trim()).filter(Boolean));

const schema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().int().default(8080),
  DATA_DIR: z.string().default("./data"),
  /** Where the console is served from, used for the Entra redirect after login. */
  PUBLIC_URL: z.string().default("http://localhost:8080"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(8),
  /** Number of reverse proxies in front of the server. 0 means connect directly, never trust forwarded headers. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  /** Per address, per minute. Sign-in attempts and device enrollment requests. */
  LOGIN_ATTEMPTS_PER_MINUTE: z.coerce.number().int().positive().default(10),
  ENROLL_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(10),
  /** Set only when the console is served from another origin than the API. */
  CORS_ORIGIN: z.string().optional(),
  /** Built-in accounts, "name:role:password" separated by commas. */
  LOCAL_USERS: z.string().default(""),

  LDAP_URL: z.string().optional(),
  LDAP_NAME: z.string().default("Corporate directory"),
  LDAP_BIND_DN: z.string().optional(),
  LDAP_BIND_PASSWORD: z.string().optional(),
  LDAP_USER_BASE_DN: z.string().optional(),
  /** {username} is replaced by the escaped login. AD: (sAMAccountName={username}), OpenLDAP: (uid={username}). */
  LDAP_USER_FILTER: z.string().default("(sAMAccountName={username})"),
  LDAP_GROUP_BASE_DN: z.string().optional(),
  /** {dn} is replaced by the escaped user DN. */
  LDAP_GROUP_FILTER: z.string().default("(member={dn})"),
  LDAP_DISPLAY_NAME_ATTRIBUTE: z.string().default("displayName"),
  LDAP_TLS_REJECT_UNAUTHORIZED: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  LDAP_ADMIN_GROUPS: list,
  LDAP_OPERATOR_GROUPS: list,
  LDAP_VIEWER_GROUPS: list,

  ENTRA_TENANT_ID: z.string().optional(),
  ENTRA_CLIENT_ID: z.string().optional(),
  ENTRA_CLIENT_SECRET: z.string().optional(),
  ENTRA_REDIRECT_URI: z.string().optional(),
  ENTRA_NAME: z.string().default("Microsoft Entra ID"),
  /** Group object ids or app role values, whatever the token carries in "groups" or "roles". */
  ENTRA_ADMIN_GROUPS: list,
  ENTRA_OPERATOR_GROUPS: list,
  ENTRA_VIEWER_GROUPS: list,
});

export type Config = ReturnType<typeof loadConfig>;

export interface LdapConfig {
  url: string;
  name: string;
  bindDn: string;
  bindPassword: string;
  userBaseDn: string;
  userFilter: string;
  groupBaseDn: string;
  groupFilter: string;
  displayNameAttribute: string;
  rejectUnauthorized: boolean;
}

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  name: string;
}

export interface RoleGroups {
  admin: string[];
  operator: string[];
  viewer: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const raw = parsed.data;

  const ldap = optionalGroup("LDAP", {
    url: raw.LDAP_URL,
    bindDn: raw.LDAP_BIND_DN,
    bindPassword: raw.LDAP_BIND_PASSWORD,
    userBaseDn: raw.LDAP_USER_BASE_DN,
  }, (required): LdapConfig => ({
    ...required,
    name: raw.LDAP_NAME,
    userFilter: raw.LDAP_USER_FILTER,
    groupBaseDn: raw.LDAP_GROUP_BASE_DN ?? required.userBaseDn,
    groupFilter: raw.LDAP_GROUP_FILTER,
    displayNameAttribute: raw.LDAP_DISPLAY_NAME_ATTRIBUTE,
    rejectUnauthorized: raw.LDAP_TLS_REJECT_UNAUTHORIZED,
  }));

  const entra = optionalGroup("ENTRA", {
    tenantId: raw.ENTRA_TENANT_ID,
    clientId: raw.ENTRA_CLIENT_ID,
    clientSecret: raw.ENTRA_CLIENT_SECRET,
    redirectUri: raw.ENTRA_REDIRECT_URI,
  }, (required): EntraConfig => ({ ...required, name: raw.ENTRA_NAME }));

  return {
    nodeEnv: raw.NODE_ENV,
    port: raw.PORT,
    dataDir: raw.DATA_DIR,
    publicUrl: raw.PUBLIC_URL.replace(/\/$/, ""),
    sessionSecret: raw.SESSION_SECRET,
    sessionTtlHours: raw.SESSION_TTL_HOURS,
    corsOrigin: raw.CORS_ORIGIN,
    trustProxyHops: raw.TRUST_PROXY_HOPS,
    loginAttemptsPerMinute: raw.LOGIN_ATTEMPTS_PER_MINUTE,
    enrollRequestsPerMinute: raw.ENROLL_REQUESTS_PER_MINUTE,
    localUsers: raw.LOCAL_USERS,
    ldap,
    ldapGroups: { admin: raw.LDAP_ADMIN_GROUPS, operator: raw.LDAP_OPERATOR_GROUPS, viewer: raw.LDAP_VIEWER_GROUPS } satisfies RoleGroups,
    entra,
    entraGroups: { admin: raw.ENTRA_ADMIN_GROUPS, operator: raw.ENTRA_OPERATOR_GROUPS, viewer: raw.ENTRA_VIEWER_GROUPS } satisfies RoleGroups,
  };
}

/**
 * A provider is enabled when all its required settings are present, disabled when none are,
 * and a startup error when only some are (almost certainly a typo that would silently disable login).
 */
function optionalGroup<R extends Record<string, string | undefined>, T>(
  label: string,
  required: R,
  build: (complete: { [K in keyof R]: string }) => T,
): T | null {
  const present = Object.values(required).filter(Boolean);
  if (present.length === 0) return null;
  const missing = Object.entries(required).filter(([, value]) => !value).map(([key]) => key);
  if (missing.length > 0) {
    throw new Error(`${label} is partly configured, missing: ${missing.join(", ")}`);
  }
  return build(required as { [K in keyof R]: string });
}
