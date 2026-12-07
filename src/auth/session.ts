import type { LoginResponse, SessionUser } from "@ctos/contract";
import { jwtVerify, SignJWT } from "jose";

const ISSUER = "ctos-server";
const ALGORITHM = "HS256";

/**
 * Stateless signed session tokens. Chosen over server side sessions so the server can restart and scale
 * without a session store. The cost is that a role change applies at the next login, see ADR 0003.
 */
export class SessionService {
  private readonly key: Uint8Array;

  constructor(secret: string, private readonly ttlHours: number) {
    this.key = new TextEncoder().encode(secret);
  }

  async issue(user: SessionUser): Promise<LoginResponse> {
    const expiresAt = new Date(Date.now() + this.ttlHours * 3600 * 1000);
    const token = await new SignJWT({ name: user.displayName, role: user.role, provider: user.provider, email: user.email })
      .setProtectedHeader({ alg: ALGORITHM })
      .setSubject(user.username)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(this.key);
    return { token, expiresAt: expiresAt.toISOString(), user };
  }

  /** Returns the user, or null for any invalid, expired or tampered token. */
  async verify(token: string): Promise<SessionUser | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, algorithms: [ALGORITHM] });
      const { name, role, provider, email } = payload as Record<string, string>;
      if (!payload.sub || !name || !isRole(role) || (provider !== "local" && provider !== "ldap" && provider !== "entra")) return null;
      return { username: payload.sub, displayName: name, role, provider, ...(email ? { email } : {}) };
    } catch {
      return null;
    }
  }
}

function isRole(value: string | undefined): value is SessionUser["role"] {
  return value === "viewer" || value === "operator" || value === "admin";
}
