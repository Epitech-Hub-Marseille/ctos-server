import type { MaintenanceCode, Role, SessionUser } from "@ctos/contract";
import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";

/** Wrong codes a robot may try before it is locked out. */
export const MAX_WRONG_CODES = 5;
export const LOCKOUT_MS = 5 * 60_000;
/** A code stops working when its owner has not opened their profile page for this long, as their role is only checked there. */
export const CODE_LIFETIME_MS = 90 * 24 * 3_600_000;
const DIGITS = 8;
const MODULUS = 10 ** DIGITS;

interface Entry {
  username: string;
  displayName: string;
  /** Role when the person last opened their profile page. */
  role: Role;
  /** Raised to get another code. */
  version: number;
  issuedAt: string;
  seenAt: string;
}

export type MaintenanceOutcome = { ok: true; name: string } | { ok: false; waitSeconds?: number };

/**
 * The maintenance codes of operators and admins, for opening the preferences of a robot. A code is
 * made from the server secret, the username and a counter, so nothing secret is stored beside it, it
 * can be shown again on the profile page, and renewing is raising the counter. A robot that types
 * wrong codes is locked out for a while, because eight digits can be tried.
 */
export class MaintenanceCodes {
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();

  private constructor(
    private readonly entries: Collection<Entry>,
    private readonly secret: string,
    private readonly now: () => number,
  ) {}

  static async load(database: Database, secret: string, now: () => number = Date.now): Promise<MaintenanceCodes> {
    return new MaintenanceCodes(database.collection<Entry>("maintenance"), secret, now);
  }

  /** The code of this person, made on first use. */
  async codeOf(user: SessionUser): Promise<MaintenanceCode> {
    return this.issue(user, false);
  }

  /** A new code in place of the old one, which stops working. */
  async renew(user: SessionUser): Promise<MaintenanceCode> {
    const code = await this.issue(user, true);
    log("maintenance.renewed", { actor: user.username });
    return code;
  }

  /** Looks for the owner of a code typed on a robot. Every try counts, right or wrong. */
  async check(deviceId: string, code: string): Promise<MaintenanceOutcome> {
    const now = this.now();
    const state = this.failures.get(deviceId) ?? { count: 0, lockedUntil: 0 };
    if (state.lockedUntil > now) return { ok: false, waitSeconds: Math.ceil((state.lockedUntil - now) / 1000) };
    const owner = (await this.entries.all()).find((entry) => this.isValid(entry, now) && this.matches(entry, code));
    if (owner) {
      this.failures.delete(deviceId);
      log("maintenance.opened", { deviceId, username: owner.username });
      return { ok: true, name: owner.displayName };
    }
    state.count += 1;
    if (state.count >= MAX_WRONG_CODES) {
      this.failures.set(deviceId, { count: 0, lockedUntil: now + LOCKOUT_MS });
      log("maintenance.locked", { deviceId });
      return { ok: false, waitSeconds: LOCKOUT_MS / 1000 };
    }
    this.failures.set(deviceId, state);
    log("maintenance.refused", { deviceId, wrongInARow: state.count });
    return { ok: false };
  }

  private async issue(user: SessionUser, renew: boolean): Promise<MaintenanceCode> {
    if (user.role !== "operator" && user.role !== "admin") {
      throw new HttpError(403, "forbidden", "Only operators and admins have a maintenance code");
    }
    const now = new Date(this.now()).toISOString();
    const known = await this.entries.get(user.username);
    const others = (await this.entries.all()).filter((entry) => entry.username !== user.username);
    let version = known ? known.version + (renew ? 1 : 0) : 1;
    // Two people must never share a code, or a code would name the wrong person.
    while (others.some((entry) => this.codeFor(user.username, version) === this.codeFor(entry.username, entry.version))) version += 1;
    const entry: Entry = {
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      version,
      issuedAt: known && known.version === version ? known.issuedAt : now,
      seenAt: now,
    };
    await this.entries.put(user.username, entry);
    return { code: this.codeFor(user.username, version), issuedAt: entry.issuedAt };
  }

  private isValid(entry: Entry, now: number): boolean {
    return (entry.role === "operator" || entry.role === "admin") && now - Date.parse(entry.seenAt) < CODE_LIFETIME_MS;
  }

  private matches(entry: Entry, code: string): boolean {
    const wanted = Buffer.from(this.codeFor(entry.username, entry.version));
    const given = Buffer.from(code);
    return wanted.length === given.length && timingSafeEqual(wanted, given);
  }

  private codeFor(username: string, version: number): string {
    const digest = createHmac("sha256", this.secret).update(`maintenance|${username}|${version}`).digest();
    return String(digest.readUIntBE(0, 6) % MODULUS).padStart(DIGITS, "0");
  }
}
