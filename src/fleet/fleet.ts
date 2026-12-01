import { randomUUID } from "node:crypto";
import {
  validateCommand,
  type Capabilities,
  type CommandRecord,
  type CommandRequest,
  type Device,
  type ServerMessage,
  type TelemetrySample,
} from "@ctos/contract";
import type { DeviceMessage } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";
import { log } from "../log.js";
import type { DeviceRegistry } from "./registry.js";

const LOW_BATTERY_PERCENT = 20;
const MAX_COMMANDS_PER_DEVICE = 50;
const DEFAULT_ORDER_TIMEOUT_MS = 30_000;
const REPLACED_CLOSE_CODE = 4409;
const REVOKED_CLOSE_CODE = 4403;

/** What the fleet needs from a connected device, so it does not depend on WebSocket details. */
export interface DeviceConnection {
  sendCommand(payload: { commandId: string; action: string; params: CommandRequest["params"]; direct: boolean }): boolean;
  close(code: number): void;
}

interface LiveDevice {
  connection: DeviceConnection;
  batteryPercent: number;
  lastSeen: string;
}

type Listener = (message: ServerMessage) => void;
type Payload<T extends DeviceMessage["type"]> = Extract<DeviceMessage, { type: T }>["payload"];

/**
 * Live state of the fleet: who is connected, command history and fan-out to the console.
 * Enrollment data lives in the registry, everything here is rebuilt as devices reconnect.
 */
export class FleetService {
  private readonly live = new Map<string, LiveDevice>();
  private readonly commands = new Map<string, CommandRecord[]>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly orderTimeoutMs = DEFAULT_ORDER_TIMEOUT_MS,
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  listDevices(): Device[] {
    return this.registry.list().filter((record) => record.status === "active").map((record) => this.toDevice(record.deviceId)!);
  }

  getDevice(deviceId: string): Device | null {
    return this.toDevice(deviceId);
  }

  capabilities(deviceId: string): Capabilities | null {
    const record = this.registry.get(deviceId);
    if (!record || record.status !== "active" || !record.actions) return null;
    return { deviceId, protocol: record.protocol ?? "unknown", actions: record.actions };
  }

  commandsFor(deviceId: string): CommandRecord[] {
    return this.commands.get(deviceId) ?? [];
  }

  /** A newer connection replaces the older one, which is closed with 4409. */
  attach(deviceId: string, connection: DeviceConnection): void {
    const previous = this.live.get(deviceId);
    this.live.set(deviceId, { connection, batteryPercent: previous?.batteryPercent ?? 0, lastSeen: new Date().toISOString() });
    if (previous) previous.connection.close(REPLACED_CLOSE_CODE);
    this.publishStatus(deviceId);
  }

  detach(deviceId: string, connection: DeviceConnection): void {
    const current = this.live.get(deviceId);
    if (current?.connection !== connection) return; // already replaced by a newer connection
    this.live.delete(deviceId);
    this.failOpenCommands(deviceId, "The device disconnected");
    this.publishStatus(deviceId);
  }

  revoke(deviceId: string): void {
    this.live.get(deviceId)?.connection.close(REVOKED_CLOSE_CODE);
  }

  onCapabilities(deviceId: string, report: Payload<"capabilities.report">): void {
    this.registry.saveCapabilities(deviceId, report.protocol, report.actions);
    this.publishStatus(deviceId);
  }

  onTelemetry(deviceId: string, telemetry: Payload<"telemetry">): void {
    const live = this.live.get(deviceId);
    if (!live) return;
    live.batteryPercent = telemetry.batteryPercent;
    live.lastSeen = new Date().toISOString();
    const sample: TelemetrySample = { deviceId, at: live.lastSeen, batteryPercent: telemetry.batteryPercent, metrics: telemetry.metrics };
    this.publish({ type: "telemetry", sample });
  }

  onCommandResult(deviceId: string, result: Payload<"command.result">): void {
    const record = this.commandsFor(deviceId).find((command) => command.id === result.ref);
    if (!record) return; // unknown ref: late answer for a command already timed out, or a confused device
    this.update(record, result.status, result.message);
  }

  /** Validates, records and sends a command. Throws HttpError with a code the API maps to a status. */
  submit(deviceId: string, request: CommandRequest, actor: string, requestId?: string): CommandRecord {
    const device = this.toDevice(deviceId);
    const capabilities = this.capabilities(deviceId);
    const live = this.live.get(deviceId);
    if (!device || !capabilities) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    if (!live) throw new HttpError(409, "device_offline", `Device "${deviceId}" is offline`);

    const problems = validateCommand(request, capabilities.actions);
    if (problems.length > 0) throw new HttpError(400, "invalid_command", problems.join("; "));

    const isDirect = capabilities.actions.find((action) => action.name === request.action)?.mode === "direct";
    const now = new Date().toISOString();
    const record: CommandRecord = {
      id: randomUUID(), deviceId, action: request.action, params: request.params, status: "accepted", createdAt: now, updatedAt: now,
    };
    const sent = live.connection.sendCommand({ commandId: record.id, action: request.action, params: request.params, direct: isDirect });
    if (!sent) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);

    // Direct actions are applied but never recorded, see ADR 0001.
    if (isDirect) return { ...record, status: "succeeded" };

    log("command", { actor, deviceId, action: request.action });
    this.commands.set(deviceId, [record, ...this.commandsFor(deviceId)].slice(0, MAX_COMMANDS_PER_DEVICE));
    this.publish({ type: "command.update", requestId, command: { ...record } });
    this.timers.set(record.id, setTimeout(() => this.update(record, "failed", "No answer from the device"), this.orderTimeoutMs));
    return { ...record };
  }

  private update(record: CommandRecord, status: CommandRecord["status"], message?: string): void {
    if (record.status === "succeeded" || record.status === "failed" || record.status === "rejected") return; // final already
    record.status = status;
    record.message = message;
    record.updatedAt = new Date().toISOString();
    if (status !== "running" && status !== "accepted") {
      clearTimeout(this.timers.get(record.id));
      this.timers.delete(record.id);
    }
    this.publish({ type: "command.update", command: { ...record } });
  }

  private failOpenCommands(deviceId: string, reason: string): void {
    for (const record of this.commandsFor(deviceId)) {
      if (record.status === "accepted" || record.status === "running") this.update(record, "failed", reason);
    }
  }

  private toDevice(deviceId: string): Device | null {
    const record = this.registry.get(deviceId);
    if (!record || record.status !== "active") return null;
    const live = this.live.get(deviceId);
    const batteryPercent = live?.batteryPercent ?? 0;
    return {
      id: record.deviceId,
      name: record.name,
      model: record.model,
      protocol: record.protocol ?? "unknown",
      status: !live ? "offline" : batteryPercent < LOW_BATTERY_PERCENT ? "degraded" : "online",
      batteryPercent,
      lastSeen: live?.lastSeen ?? record.decidedAt ?? record.requestedAt,
    };
  }

  private publishStatus(deviceId: string): void {
    const device = this.toDevice(deviceId);
    if (device) this.publish({ type: "device.status", device });
  }

  private publish(message: ServerMessage): void {
    for (const listener of this.listeners) listener(message);
  }
}
