import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { API_KEY_PREFIX, type ApiKey, type ApiKeyRequest, type CreatedApiKey } from "@ctos/contract";
import type { Collection, Database } from "../db/database.js";
import { HttpError } from "./errors.js";

const SECRET_BYTES = 32;
const PREFIX_SHOWN_CHARS = API_KEY_PREFIX.length + 6;
const DAY_MS = 24 * 3600_000;
/** The use is written down at most this often, so that every call does not write to the database. */
const LAST_USED_WRITE_MS = 5 * 60_000;
const MAX_KEYS = 200;

/** What is kept: the hash of the secret, never the secret. */
type StoredKey = ApiKey & { secretHash: string };

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

const withoutHash = ({ secretHash: _hash, ...key }: StoredKey): ApiKey => key;

/**
 * Keys for programs, made by admins (decision 0019). The secret is long and random, so a fast hash is
 * enough to store it and nothing can be guessed from the database. It is shown once, when created.
 */
export class ApiKeyService {
  private constructor(
    private readonly collection: Collection<StoredKey>,
    private keys: StoredKey[],
    private readonly now: () => number,
  ) {}

  static async load(database: Database, now: () => number = Date.now): Promise<ApiKeyService> {
    const collection = database.collection<StoredKey>("apiKeys");
    return new ApiKeyService(collection, await collection.all(), now);
  }

  list(): ApiKey[] {
    return this.keys.map(withoutHash).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async create(request: ApiKeyRequest, createdBy: string): Promise<CreatedApiKey> {
    if (this.keys.length >= MAX_KEYS) throw new HttpError(400, "invalid_command", "Too many keys, delete the ones that are no longer used");
    const secret = API_KEY_PREFIX + randomBytes(SECRET_BYTES).toString("base64url");
    const createdAt = new Date(this.now());
    const key: StoredKey = {
      id: randomUUID(),
      name: request.name,
      prefix: secret.slice(0, PREFIX_SHOWN_CHARS),
      scopes: [...new Set(request.scopes)],
      ...(request.deviceIds?.length ? { deviceIds: [...new Set(request.deviceIds)] } : {}),
      ...(request.actions?.length ? { actions: [...new Set(request.actions)] } : {}),
      createdBy,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + request.expiresInDays * DAY_MS).toISOString(),
      secretHash: hashOf(secret),
    };
    this.keys.push(key);
    await this.collection.put(key.id, key);
    return { ...withoutHash(key), secret };
  }

  /** Stops the key at once. It stays in the list as a record of what existed. */
  async revoke(id: string): Promise<ApiKey> {
    const key = this.keys.find((candidate) => candidate.id === id);
    if (!key) throw new HttpError(404, "not_found", `Unknown key "${id}"`);
    key.revokedAt ??= new Date(this.now()).toISOString();
    await this.collection.put(key.id, key);
    return withoutHash(key);
  }

  /** Deletes the record of a key that is revoked or has ended. */
  async remove(id: string): Promise<void> {
    const key = this.keys.find((candidate) => candidate.id === id);
    if (!key) throw new HttpError(404, "not_found", `Unknown key "${id}"`);
    if (this.isUsable(key)) throw new HttpError(400, "invalid_command", "Revoke the key before deleting it");
    this.keys = this.keys.filter((candidate) => candidate !== key);
    await this.collection.delete(key.id);
  }

  /** The key a secret belongs to, or null for an unknown, revoked or ended one. */
  async authenticate(secret: string): Promise<ApiKey | null> {
    if (!secret.startsWith(API_KEY_PREFIX)) return null;
    const hash = Buffer.from(hashOf(secret));
    const key = this.keys.find((candidate) => {
      const stored = Buffer.from(candidate.secretHash);
      return stored.length === hash.length && timingSafeEqual(stored, hash);
    });
    if (!key || !this.isUsable(key)) return null;
    await this.noteUse(key);
    return withoutHash(key);
  }

  private isUsable(key: StoredKey): boolean {
    return !key.revokedAt && Date.parse(key.expiresAt) > this.now();
  }

  private async noteUse(key: StoredKey): Promise<void> {
    const last = key.lastUsedAt ? Date.parse(key.lastUsedAt) : 0;
    if (this.now() - last < LAST_USED_WRITE_MS) return;
    key.lastUsedAt = new Date(this.now()).toISOString();
    await this.collection.put(key.id, key);
  }
}
