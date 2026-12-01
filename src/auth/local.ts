import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Role, SessionUser } from "@ctos/contract";
import { HttpError } from "./errors.js";

const MIN_PASSWORD_LENGTH = 8;
const KEY_LENGTH = 32;
const ROLES: Role[] = ["viewer", "operator", "admin"];

interface LocalUser {
  username: string;
  role: Role;
  salt: Buffer;
  hash: Buffer;
}

const hashPassword = (password: string, salt: Buffer) => scryptSync(password, salt, KEY_LENGTH);

/**
 * Reads "alice:admin:secret1234,bob:viewer:other-secret" and hashes the passwords with scrypt.
 * The password is everything after the second colon, so it may contain colons but not commas.
 * Fails at startup on any malformed entry rather than silently dropping a user.
 */
export function parseLocalUsers(spec: string): LocalUser[] {
  const users: LocalUser[] = [];
  for (const entry of spec.split(",").map((part) => part.trim()).filter(Boolean)) {
    const [username, role, ...rest] = entry.split(":");
    const password = rest.join(":");
    if (!username || !ROLES.includes(role as Role)) {
      throw new Error(`LOCAL_USERS entry "${username ?? ""}" must look like name:role:password with role viewer, operator or admin`);
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`LOCAL_USERS password for "${username}" must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    if (users.some((user) => user.username.toLowerCase() === username.toLowerCase())) {
      throw new Error(`LOCAL_USERS lists "${username}" twice`);
    }
    const salt = randomBytes(16);
    users.push({ username, role: role as Role, salt, hash: hashPassword(password, salt) });
  }
  return users;
}

/**
 * Built-in accounts for small setups, or for a first start before a directory is connected.
 * Anything bigger should use LDAP or Entra ID so accounts are managed in one place.
 */
export class LocalAuthenticator {
  private readonly decoy = { salt: randomBytes(16), hash: randomBytes(KEY_LENGTH) };

  constructor(private readonly users: LocalUser[]) {}

  authenticate(username: string, password: string): SessionUser {
    const user = this.users.find((candidate) => candidate.username.toLowerCase() === username.toLowerCase());
    // Hash for unknown users too, so the response time does not reveal which usernames exist.
    const salt = user?.salt ?? this.decoy.salt;
    const expected = user?.hash ?? this.decoy.hash;
    const matches = timingSafeEqual(hashPassword(password, salt), expected);
    if (!user || !matches) throw new HttpError(401, "invalid_credentials", "Wrong username or password");
    return { username: user.username, displayName: user.username, role: user.role, provider: "local" };
  }
}
