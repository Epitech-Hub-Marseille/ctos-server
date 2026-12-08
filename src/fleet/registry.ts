import { randomBytes } from "node:crypto";
import { fingerprint, loadPublicKey } from "@ctos/contract/link";
import type { ActionSpec, EnrollmentRequest, EnrollmentStatus, VideoSpec, ScreenSpec, AudioSpec, Capabilities } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { Collection, Database } from "../db/database.js";

const MAX_PENDING_REQUESTS = 50;
const REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DENIED_KEY_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_NAME_LENGTH = 64;

export type DeviceReport = Required<Pick<DeviceRecord, "protocol" | "actions">> & Pick<DeviceRecord, "video" | "screen" | "audio" | "people" | "phone">;

export interface DeviceRecord {
  deviceId: string;
  name: string;
  model: string;
  publicKey: string;
  status: Exclude<EnrollmentStatus, "unknown" | "expired">;
  requestedAt: string;
  decidedAt?: string;
  /** Last capabilities the device reported, kept so the console can show them while it is offline. */
  protocol?: string;
  actions?: ActionSpec[];
  video?: VideoSpec;
  screen?: ScreenSpec;
  audio?: AudioSpec;
  people?: Capabilities["people"];
  phone?: Capabilities["phone"];
}

/**
 * Enrolled devices and enrollment requests. Records are loaded at startup and served from memory, because
 * the handshake and the fleet read them constantly. Every change is applied in memory first, so a revoke
 * takes effect even if the database write then fails, and written through to the database.
 * One server process only: a second one would not see the changes of the first.
 */
export class DeviceRegistry {
  private constructor(
    private readonly collection: Collection<DeviceRecord>,
    private records: DeviceRecord[],
    private readonly now: () => number,
  ) {}

  static async load(database: Database, now: () => number = Date.now): Promise<DeviceRegistry> {
    const collection = database.collection<DeviceRecord>("devices");
    return new DeviceRegistry(collection, await collection.all(), now);
  }

  list(): DeviceRecord[] {
    return [...this.records];
  }

  get(deviceId: string): DeviceRecord | undefined {
    return this.records.find((record) => record.deviceId === deviceId);
  }

  /** Public key for the handshake. Null for anything that is not an active device. */
  activePublicKey(deviceId: string): string | null {
    const record = this.get(deviceId);
    // A camera added by hand has no key, so nothing can sign in as it.
    return record?.status === "active" && record.publicKey ? record.publicKey : null;
  }

  async requestEnrollment(publicKey: string, model: string, name?: string): Promise<DeviceRecord> {
    try {
      loadPublicKey(publicKey);
    } catch {
      throw new HttpError(400, "invalid_command", "publicKey must be an ECDSA P-256 key (SPKI, base64)");
    }
    const existing = this.records.find((record) => record.publicKey === publicKey);
    const isStillPending = existing?.status === "pending" && !this.isExpired(existing);

    if (existing && isStillPending) return existing;
    if (existing?.status === "active" || existing?.status === "revoked") {
      throw new HttpError(400, "invalid_command", "This key is already enrolled or revoked, generate a new key pair");
    }
    if (existing?.status === "denied" && this.now() - Date.parse(existing.decidedAt ?? "") < DENIED_KEY_COOLDOWN_MS) {
      throw new HttpError(429, "rate_limited", "This key was denied recently, try again later with the admin's agreement");
    }
    if (this.records.filter((record) => record.status === "pending" && !this.isExpired(record)).length >= MAX_PENDING_REQUESTS) {
      throw new HttpError(429, "rate_limited", "Too many pending enrollment requests");
    }

    // A denied or expired request for the same key is replaced by the new one.
    this.records = this.records.filter((record) => record !== existing);
    const deviceId = `dev-${randomBytes(6).toString("hex")}`;
    const record: DeviceRecord = {
      deviceId,
      name: (name?.trim() || `${model} ${deviceId.slice(4, 8)}`).slice(0, MAX_NAME_LENGTH),
      model: model.trim().slice(0, MAX_NAME_LENGTH),
      publicKey,
      status: "pending",
      requestedAt: new Date(this.now()).toISOString(),
    };
    this.records.push(record);
    if (existing) await this.collection.delete(existing.deviceId);
    return this.save(record);
  }

  /** A camera an admin added: active at once, there is no device that could ask. */
  async addCamera(name: string): Promise<DeviceRecord> {
    const deviceId = `dev-${randomBytes(6).toString("hex")}`;
    const now = new Date(this.now()).toISOString();
    const record: DeviceRecord = {
      deviceId, name: name.trim().slice(0, MAX_NAME_LENGTH), model: "RTSP camera", publicKey: "", status: "active", requestedAt: now, decidedAt: now,
    };
    this.records.push(record);
    return this.save(record);
  }

  async approve(deviceId: string, name?: string): Promise<DeviceRecord> {
    const record = this.requirePending(deviceId);
    record.status = "active";
    record.decidedAt = new Date(this.now()).toISOString();
    if (name?.trim()) record.name = name.trim().slice(0, MAX_NAME_LENGTH);
    return this.save(record);
  }

  async deny(deviceId: string): Promise<DeviceRecord> {
    const record = this.requirePending(deviceId);
    record.status = "denied";
    record.decidedAt = new Date(this.now()).toISOString();
    return this.save(record);
  }

  async revoke(deviceId: string): Promise<DeviceRecord> {
    const record = this.get(deviceId);
    if (!record) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    record.status = "revoked";
    record.decidedAt = new Date(this.now()).toISOString();
    return this.save(record);
  }

  async saveCapabilities(deviceId: string, report: DeviceReport): Promise<void> {
    const record = this.get(deviceId);
    if (!record) return;
    record.protocol = report.protocol;
    record.actions = report.actions;
    record.video = report.video;
    record.screen = report.screen;
    record.audio = report.audio;
    record.people = report.people;
    record.phone = report.phone;
    await this.save(record);
  }

  toEnrollment(record: DeviceRecord): EnrollmentRequest {
    const isExpired = record.status === "pending" && this.isExpired(record);
    return {
      deviceId: record.deviceId,
      name: record.name,
      model: record.model,
      fingerprint: record.publicKey ? fingerprint(record.publicKey) : "",
      status: isExpired ? "expired" : record.status,
      requestedAt: record.requestedAt,
    };
  }

  private isExpired(record: DeviceRecord): boolean {
    return this.now() - Date.parse(record.requestedAt) > REQUEST_LIFETIME_MS;
  }

  private requirePending(deviceId: string): DeviceRecord {
    const record = this.get(deviceId);
    if (!record) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    if (record.status !== "pending" || this.isExpired(record)) {
      throw new HttpError(400, "invalid_command", `Request ${deviceId} is not pending`);
    }
    return record;
  }

  private async save(record: DeviceRecord): Promise<DeviceRecord> {
    await this.collection.put(record.deviceId, record);
    return record;
  }
}
