import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Role, SessionUser } from "@ctos/contract";
import type { Collection } from "../db/database.js";
import { HttpError } from "./errors.js";

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
const TEMPORARY_PASSWORD_BYTES = 15;
const KEY_LENGTH = 32;
const ROLES: Role[] = ["viewer", "operator", "admin"];

export interface ListedUser {
  username: string;
  role: Role;
}

export interface LocalAccount extends ListedUser {
  salt: string;
  hash: string;
  /** True while the password is the temporary one the server generated. */
  mustChangePassword: boolean;
}

export interface TemporaryPassword {
  username: string;
  password: string;
}

const hashPassword = (password: string, salt: Buffer) => scryptSync(password, salt, KEY_LENGTH);
const keyOf = (username: string) => username.toLowerCase();

/** Reads "alice:admin,bob:viewer". Fails at startup on any malformed entry rather than silently dropping a user. */
export function parseLocalUsers(spec: string): ListedUser[] {
  const users: ListedUser[] = [];
  for (const entry of spec.split(",").map((part) => part.trim()).filter(Boolean)) {
    const [username, role, ...extra] = entry.split(":");
    if (extra.length > 0) {
      throw new Error(`LOCAL_USERS entry "${username}" has a password. Use name:role only, the server generates the passwords`);
    }
    if (!username || !ROLES.includes(role as Role)) {
      throw new Error(`LOCAL_USERS entry "${username ?? ""}" must look like name:role with role viewer, operator or admin`);
    }
    if (users.some((user) => keyOf(user.username) === keyOf(username))) {
      throw new Error(`LOCAL_USERS lists "${username}" twice`);
    }
    users.push({ username, role: role as Role });
  }
  return users;
}

/**
 * Built-in accounts for small setups, or for a first start before a directory is connected.
 * The environment says which accounts exist and their role. Passwords only live in the database, hashed.
 */
export class LocalAccounts {
  private readonly decoy = { salt: randomBytes(16).toString("base64"), hash: randomBytes(KEY_LENGTH).toString("base64") };

  constructor(private readonly accounts: Collection<LocalAccount>) {}

  /** Applies the listed users: creates the new ones, updates roles and removes the ones no longer listed. */
  async synchronize(listed: ListedUser[]): Promise<TemporaryPassword[]> {
    const wanted = new Set(listed.map((user) => keyOf(user.username)));
    for (const account of await this.accounts.all()) {
      if (!wanted.has(keyOf(account.username))) await this.accounts.delete(keyOf(account.username));
    }

    const created: TemporaryPassword[] = [];
    for (const { username, role } of listed) {
      const existing = await this.accounts.get(keyOf(username));
      if (existing) await this.accounts.put(keyOf(username), { ...existing, role });
      else created.push(await this.setTemporaryPassword({ username, role }));
    }
    return created;
  }

  async authenticate(username: string, password: string): Promise<SessionUser> {
    const account = await this.verify(username, password);
    if (account.mustChangePassword) {
      throw new HttpError(403, "password_change_required", "Choose a new password to finish signing in");
    }
    return toSessionUser(account);
  }

  async changePassword(username: string, currentPassword: string, newPassword: string): Promise<SessionUser> {
    const account = await this.verify(username, currentPassword);
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      throw new HttpError(400, "invalid_command", `The new password needs ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`);
    }
    if (newPassword === currentPassword) {
      throw new HttpError(400, "invalid_command", "The new password must differ from the current one");
    }
    await this.store(account, newPassword, false);
    return toSessionUser(account);
  }

  async resetPassword(username: string): Promise<TemporaryPassword> {
    const account = await this.accounts.get(keyOf(username));
    if (!account) throw new Error(`No local account named "${username}", check LOCAL_USERS`);
    return this.setTemporaryPassword(account);
  }

  private async verify(username: string, password: string): Promise<LocalAccount> {
    const account = await this.accounts.get(keyOf(username));
    // Hash for unknown users too, so the response time does not reveal which usernames exist.
    const { salt, hash } = account ?? this.decoy;
    const matches = timingSafeEqual(hashPassword(password, Buffer.from(salt, "base64")), Buffer.from(hash, "base64"));
    if (!account || !matches) throw new HttpError(401, "invalid_credentials", "Wrong username or password");
    return account;
  }

  private async setTemporaryPassword(user: ListedUser): Promise<TemporaryPassword> {
    const password = randomBytes(TEMPORARY_PASSWORD_BYTES).toString("base64url");
    await this.store(user, password, true);
    return { username: user.username, password };
  }

  private async store({ username, role }: ListedUser, password: string, mustChangePassword: boolean): Promise<void> {
    const salt = randomBytes(16);
    await this.accounts.put(keyOf(username), {
      username,
      role,
      salt: salt.toString("base64"),
      hash: hashPassword(password, salt).toString("base64"),
      mustChangePassword,
    });
  }
}

function toSessionUser({ username, role }: ListedUser): SessionUser {
  return { username, displayName: username, role, provider: "local", ...(username.includes("@") ? { email: username.toLowerCase() } : {}) };
}
