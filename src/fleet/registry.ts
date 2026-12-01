import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fingerprint, loadPublicKey } from "@ctos/contract/link";
import type { ActionSpec, EnrollmentRequest, EnrollmentStatus, VideoSpec } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";

const MAX_PENDING_REQUESTS = 50;
const REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DENIED_KEY_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_NAME_LENGTH = 64;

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
}

/**
 * Enrolled devices and enrollment requests, kept in one JSON file. A file is enough for one server
 * process and a few hundred devices. Writes go through a temp file and a rename so a crash cannot
 * leave a half written registry. Move to a database before running several server instances.
 */
export class DeviceRegistry {
  private records: DeviceRecord[];

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
  ) {
    this.records = existsSync(filePath) ? (JSON.parse(readFileSync(filePath, "utf8")) as DeviceRecord[]) : [];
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
    return record?.status === "active" ? record.publicKey : null;
  }

  requestEnrollment(publicKey: string, model: string, name?: string): DeviceRecord {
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
    this.save();
    return record;
  }

  approve(deviceId: string, name?: string): DeviceRecord {
    const record = this.requirePending(deviceId);
    record.status = "active";
    record.decidedAt = new Date(this.now()).toISOString();
    if (name?.trim()) record.name = name.trim().slice(0, MAX_NAME_LENGTH);
    this.save();
    return record;
  }

  deny(deviceId: string): DeviceRecord {
    const record = this.requirePending(deviceId);
    record.status = "denied";
    record.decidedAt = new Date(this.now()).toISOString();
    this.save();
    return record;
  }

  revoke(deviceId: string): DeviceRecord {
    const record = this.get(deviceId);
    if (!record) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    record.status = "revoked";
    record.decidedAt = new Date(this.now()).toISOString();
    this.save();
    return record;
  }

  saveCapabilities(deviceId: string, protocol: string, actions: ActionSpec[], video?: VideoSpec): void {
    const record = this.get(deviceId);
    if (!record) return;
    record.protocol = protocol;
    record.actions = actions;
    record.video = video;
    this.save();
  }

  toEnrollment(record: DeviceRecord): EnrollmentRequest {
    const isExpired = record.status === "pending" && this.isExpired(record);
    return {
      deviceId: record.deviceId,
      name: record.name,
      model: record.model,
      fingerprint: fingerprint(record.publicKey),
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

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.records, null, 2), { mode: 0o600 });
    renameSync(temporary, this.filePath);
  }
}
