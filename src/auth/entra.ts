import { createHash, randomBytes } from "node:crypto";
import type { SessionUser } from "@ctos/contract";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { EntraConfig, RoleGroups } from "../config.js";
import type { SeenAccount } from "../people/accountDirectory.js";
import { HttpError } from "./errors.js";
import { ENTRA_APP_ROLES, highestRole, roleForGroups } from "./roles.js";

const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
const LOGIN_HOST = "https://login.microsoftonline.com";

interface PendingLogin {
  nonce: string;
  codeVerifier: string;
  expiresAt: number;
}

type KeyResolver = JWTVerifyGetKey | CryptoKey | Uint8Array;

/**
 * Microsoft Entra ID sign-in, authorization code flow with PKCE, run by the server (confidential client).
 * Single tenant on purpose: the issuer is pinned to the configured tenant.
 */
export class EntraAuthenticator {
  private readonly pending = new Map<string, PendingLogin>();
  private readonly keys: KeyResolver;

  constructor(
    private readonly config: EntraConfig,
    /** Read at every sign-in, so changes to the authorized groups apply without a restart. */
    private readonly groups: () => RoleGroups,
    options: { keys?: KeyResolver; fetchImpl?: typeof fetch; observe?: (account: SeenAccount) => void } = {},
  ) {
    this.keys = options.keys ?? createRemoteJWKSet(new URL(`${LOGIN_HOST}/${config.tenantId}/discovery/v2.0/keys`));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.observe = options.observe ?? (() => undefined);
  }

  private readonly observe: (account: SeenAccount) => void;

  private readonly fetchImpl: typeof fetch;

  /** URL to send the browser to. Remembers state, nonce and PKCE verifier for the callback. */
  buildAuthorizationUrl(now = Date.now()): string {
    this.sweep(now);
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    this.pending.set(state, { nonce, codeVerifier, expiresAt: now + PENDING_LOGIN_TTL_MS });

    const url = new URL(`${LOGIN_HOST}/${this.config.tenantId}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      response_type: "code",
      redirect_uri: this.config.redirectUri,
      response_mode: "query",
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return url.toString();
  }

  /** Finishes the login from the callback query. Throws HttpError with a message safe to show. */
  async completeLogin(code: string | undefined, state: string | undefined, now = Date.now()): Promise<SessionUser> {
    const pending = state ? this.pending.get(state) : undefined;
    if (state) this.pending.delete(state); // single use, also on failure
    if (!code || !pending || pending.expiresAt < now) {
      throw new HttpError(401, "unauthorized", "The sign-in expired or was already used, start again");
    }
    const idToken = await this.exchangeCode(code, pending.codeVerifier);
    return this.userFromIdToken(idToken, pending.nonce);
  }

  private async exchangeCode(code: string, codeVerifier: string): Promise<string> {
    const response = await this.fetchImpl(`${LOGIN_HOST}/${this.config.tenantId}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: this.config.redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as { id_token?: string; error_description?: string };
    if (!response.ok || !body.id_token) {
      throw new HttpError(401, "unauthorized", "Microsoft refused the sign-in");
    }
    return body.id_token;
  }

  /** Validates signature, issuer, audience, expiry, tenant and nonce, then maps groups to a role. */
  async userFromIdToken(idToken: string, expectedNonce: string): Promise<SessionUser> {
    let claims: Record<string, unknown>;
    try {
      const verified = await jwtVerify(idToken, this.keys as CryptoKey, {
        issuer: `${LOGIN_HOST}/${this.config.tenantId}/v2.0`,
        audience: this.config.clientId,
        algorithms: ["RS256"],
      });
      claims = verified.payload as Record<string, unknown>;
    } catch {
      throw new HttpError(401, "unauthorized", "The Microsoft token is not valid");
    }
    if (claims.nonce !== expectedNonce || claims.tid !== this.config.tenantId) {
      throw new HttpError(401, "unauthorized", "The Microsoft token is not valid");
    }
    const role = highestRole(
      roleForGroups(ENTRA_APP_ROLES, asStrings(claims.roles)),
      roleForGroups(this.groups(), asStrings(claims.groups)),
    );
    if (!role) throw refusal(claims);

    const username = String(claims.preferred_username ?? claims.email ?? claims.oid ?? "");
    if (!username) throw new HttpError(401, "unauthorized", "The Microsoft token has no user name");
    // The user principal name is controlled by the tenant, the "email" claim can be edited and is not verified.
    const address = username.includes("@") ? username : typeof claims.email === "string" ? claims.email : undefined;
    const email = address?.toLowerCase();
    this.observe({ email, username, provider: "entra", role, memberOf: [...asStrings(claims.groups), ...asStrings(claims.roles)] });
    return { username, displayName: String(claims.name ?? username), role, provider: "entra", ...(email ? { email } : {}) };
  }

  private sweep(now: number): void {
    for (const [state, login] of this.pending) if (login.expiresAt < now) this.pending.delete(state);
  }
}

function refusal(claims: Record<string, unknown>): HttpError {
  const message = hasGroupOverage(claims)
    ? "Your account is in too many groups for the token to list them. Ask an administrator to assign you an app role"
    : "Your account is not a member of any ctOS group";
  return new HttpError(403, "forbidden", message);
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

/** Entra drops the groups claim above 200 groups and points to Graph instead. */
function hasGroupOverage(claims: Record<string, unknown>): boolean {
  const names = claims._claim_names as Record<string, unknown> | undefined;
  return Boolean(names && "groups" in names);
}
