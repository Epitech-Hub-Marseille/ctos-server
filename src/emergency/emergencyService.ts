import type { EmergencyKind, EmergencyState, SecurityKey, SessionUser } from "@ctos/contract";
import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";
import { log } from "../log.js";

/** How long somebody counts as "about to enter a code" after their window last said so. */
export const ARM_LIFETIME_MS = 45_000;
/** The warning goes out at most this often, whatever is opened and closed. */
export const NOTICE_COOLDOWN_MS = 60_000;
/** Wrong keys an admin may try before they are locked out of the emergencies for a while. */
export const MAX_WRONG_KEYS = 3;
export const KEY_LOCKOUT_MS = 10 * 60_000;
const KEY_DIGITS = 12;
const MODULUS = 10 ** KEY_DIGITS;
const STATE_ID = "state";

interface KeyEntry {
  username: string;
  version: number;
  issuedAt: string;
}

interface StoredState extends EmergencyState {
  kind: EmergencyState["kind"];
}

type Listener = (state: EmergencyState) => void;

/**
 * The two emergencies of ctOS (decision 0028): isolating the AI network and the central lockdown. They are
 * started by an admin with the admin's own Security Execution Key (SEK) and ended the same way, so nothing
 * but a person with a key can change them. The state is kept in the database, so a restart of the server
 * does not end an emergency. A key is made from the server secret, the username and a counter, like the
 * maintenance codes, so it can be shown again on the profile page and renewing is raising the counter.
 */
export class EmergencyService {
  private current: StoredState = { kind: "none" };
  private readonly armed = new Map<string, number>();
  private readonly lastNoticeAt = new Map<EmergencyKind, number>();
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();
  private readonly changeListeners: Listener[] = [];
  private readonly noticeListeners: Array<(kind: EmergencyKind) => void> = [];
  private readonly calmListeners: Array<() => void> = [];

  private constructor(
    private readonly keys: Collection<KeyEntry>,
    private readonly states: Collection<StoredState>,
    private readonly secret: string,
    private readonly now: () => number,
  ) {}

  static async load(database: Database, secret: string, now: () => number = Date.now): Promise<EmergencyService> {
    const service = new EmergencyService(database.collection<KeyEntry>("security-keys"), database.collection<StoredState>("emergency"), secret, now);
    const stored = await service.states.get(STATE_ID);
    if (stored) service.current = stored;
    return service;
  }

  state(): EmergencyState {
    return { ...this.current };
  }

  isLockdown(): boolean {
    return this.current.kind === "lockdown";
  }

  isAiShutdown(): boolean {
    return this.current.kind === "ai-shutdown";
  }

  onChange(listener: Listener): void {
    this.changeListeners.push(listener);
  }

  /** Somebody is about to enter an emergency code and nothing is happening yet. */
  onNotice(listener: (kind: EmergencyKind) => void): void {
    this.noticeListeners.push(listener);
  }

  /** Nobody has a window open any more, or an emergency began: a warning that was given no longer holds. */
  onCalm(listener: () => void): void {
    this.calmListeners.push(listener);
  }

  /**
   * An admin opened the window of an emergency and may enter a key. The first time (and then at most once a
   * minute for each procedure) every robot is warned, and told which procedure it is. Nothing is announced under lockdown, there is nothing left to warn.
   */
  arm(user: Pick<SessionUser, "username">, kind: EmergencyKind): void {
    const now = this.now();
    this.armed.set(`${user.username}|${kind}`, now + ARM_LIFETIME_MS);
    if (this.isLockdown() || now - (this.lastNoticeAt.get(kind) ?? -Infinity) < NOTICE_COOLDOWN_MS) return;
    this.lastNoticeAt.set(kind, now);
    log("emergency.notice", { actor: user.username, kind });
    this.noticeListeners.forEach((listener) => listener(kind));
  }

  disarm(user: Pick<SessionUser, "username">, kind: EmergencyKind): void {
    this.armed.delete(`${user.username}|${kind}`);
    const now = this.now();
    if (![...this.armed.values()].some((until) => until > now)) this.calmListeners.forEach((listener) => listener());
  }

  /** Starts an emergency with the key of the admin who asks. */
  async start(user: SessionUser, kind: EmergencyKind, key: string): Promise<EmergencyState> {
    await this.requireKey(user, key);
    if (this.current.kind === kind) return this.state();
    if (this.isLockdown()) throw new HttpError(409, "invalid_command", "The lockdown has to be lifted first");
    this.armed.delete(`${user.username}|${kind}`);
    this.calmListeners.forEach((listener) => listener());
    await this.change({ kind, since: new Date(this.now()).toISOString(), by: user.displayName });
    log("emergency.started", { kind, actor: user.username });
    return this.state();
  }

  /** Ends whatever emergency is on, with the key of the admin who asks. */
  async lift(user: SessionUser, key: string): Promise<EmergencyState> {
    await this.requireKey(user, key);
    if (this.current.kind === "none") return this.state();
    const was = this.current.kind;
    await this.change({ kind: "none" });
    log("emergency.lifted", { kind: was, actor: user.username });
    return this.state();
  }

  /** Checks the key of an admin for something else that needs it, with the same limit on wrong keys. Changes nothing. */
  async verifyKey(user: SessionUser, key: string): Promise<void> {
    await this.requireKey(user, key);
  }

  async keyOf(user: SessionUser): Promise<SecurityKey> {
    return this.issue(user, false);
  }

  async renew(user: SessionUser): Promise<SecurityKey> {
    const key = await this.issue(user, true);
    log("emergency.key_renewed", { actor: user.username });
    return key;
  }

  private async change(next: StoredState): Promise<void> {
    this.current = next;
    await this.states.put(STATE_ID, next);
    this.changeListeners.forEach((listener) => listener(this.state()));
  }

  private async requireKey(user: SessionUser, key: string): Promise<void> {
    if (user.role !== "admin") throw new HttpError(403, "forbidden", "Only admins can use the emergency procedures");
    const now = this.now();
    const failure = this.failures.get(user.username) ?? { count: 0, lockedUntil: 0 };
    if (failure.lockedUntil > now) {
      throw new HttpError(429, "rate_limited", `Too many wrong keys, try again in ${Math.ceil((failure.lockedUntil - now) / 1000)} seconds`);
    }
    const entry = await this.keys.get(user.username);
    const wanted = Buffer.from(entry ? this.keyFor(user.username, entry.version) : "");
    const given = Buffer.from(key);
    if (entry && wanted.length === given.length && timingSafeEqual(wanted, given)) {
      this.failures.delete(user.username);
      return;
    }
    failure.count += 1;
    if (failure.count >= MAX_WRONG_KEYS) {
      this.failures.set(user.username, { count: 0, lockedUntil: now + KEY_LOCKOUT_MS });
      log("emergency.key_locked", { actor: user.username });
    } else {
      this.failures.set(user.username, failure);
    }
    log("emergency.key_refused", { actor: user.username });
    throw new HttpError(403, "forbidden", "That is not your Security Execution Key");
  }

  private async issue(user: SessionUser, renew: boolean): Promise<SecurityKey> {
    if (user.role !== "admin") throw new HttpError(403, "forbidden", "Only admins have a Security Execution Key");
    const known = await this.keys.get(user.username);
    const version = known ? known.version + (renew ? 1 : 0) : 1;
    const entry: KeyEntry = {
      username: user.username,
      version,
      issuedAt: known && known.version === version ? known.issuedAt : new Date(this.now()).toISOString(),
    };
    await this.keys.put(user.username, entry);
    return { key: this.keyFor(user.username, version), issuedAt: entry.issuedAt };
  }

  private keyFor(username: string, version: number): string {
    const digest = createHmac("sha256", this.secret).update(`sek|${username}|${version}`).digest();
    return String(digest.readUIntBE(0, 6) % MODULUS).padStart(KEY_DIGITS, "0");
  }
}
