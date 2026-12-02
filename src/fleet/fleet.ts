import { randomUUID } from "node:crypto";
import {
  validateCommand,
  type Capabilities,
  type CommandRecord,
  type CommandRequest,
  type Device,
  type Role,
  type ServerMessage,
  type SessionUser,
  type TelemetrySample,
} from "@ctos/contract";
import type { DeviceMessage } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";
import { log } from "../log.js";
import type { DeviceRegistry } from "./registry.js";

const LOW_BATTERY_PERCENT = 20;
const MAX_COMMANDS_PER_DEVICE = 50;
const DEFAULT_CONTROL_IDLE_MS = 30_000;
const MAX_CONTROLLER_NAME = 64;
const DEFAULT_ORDER_TIMEOUT_MS = 30_000;
const DEFAULT_VIDEO_FPS = 10;
/** Frames arriving faster than the agreed rate (plus a little slack for jitter) are dropped. */
const VIDEO_RATE_SLACK = 0.8;
const JPEG_BASE64_PREFIX = "/9j/"; // base64 of the JPEG signature FF D8 FF
const REPLACED_CLOSE_CODE = 4409;
const REVOKED_CLOSE_CODE = 4403;

/** What the fleet needs from a connected device, so it does not depend on WebSocket details. */
export interface DeviceConnection {
  /** Tells the device who is in control, or that control ended. */
  setController(controller: Controller): void;
  /** Asks the device to start or stop sending video.frame. */
  setVideo(streaming: boolean, fps: number): boolean;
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

/** Who is acting on a device, as announced to it. */
export interface Controller {
  active: boolean;
  userName: string;
  role: Role;
}

type CommandingUser = Pick<SessionUser, "username" | "displayName" | "role">;

/**
 * Live state of the fleet: who is connected, command history and fan-out to the console.
 * Enrollment data lives in the registry, everything here is rebuilt as devices reconnect.
 */
export class FleetService {
  private readonly live = new Map<string, LiveDevice>();
  private readonly commands = new Map<string, CommandRecord[]>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly listeners = new Set<Listener>();
  private readonly watchers = new Map<string, Set<string>>();
  private readonly lastFrameAt = new Map<string, number>();

  private readonly controllers = new Map<string, { controller: Controller; idleTimer: NodeJS.Timeout }>();

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly orderTimeoutMs = DEFAULT_ORDER_TIMEOUT_MS,
    private readonly controlIdleMs = DEFAULT_CONTROL_IDLE_MS,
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
    return { deviceId, protocol: record.protocol ?? "unknown", actions: record.actions, video: record.video };
  }

  commandsFor(deviceId: string): CommandRecord[] {
    return this.commands.get(deviceId) ?? [];
  }

  /** A newer connection replaces the older one, which is closed with 4409. */
  attach(deviceId: string, connection: DeviceConnection): void {
    const previous = this.live.get(deviceId);
    this.live.set(deviceId, { connection, batteryPercent: previous?.batteryPercent ?? 0, lastSeen: new Date().toISOString() });
    if (previous) previous.connection.close(REPLACED_CLOSE_CODE);
    const held = this.controllers.get(deviceId);
    if (held) connection.setController(held.controller);
    // Someone was already watching before the device (re)connected: resume the stream.
    if (this.watchers.get(deviceId)?.size) connection.setVideo(true, this.videoFps(deviceId));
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
    this.registry.saveCapabilities(deviceId, report.protocol, report.actions, report.video).catch((error: unknown) => {
      log("database.error", { deviceId, cause: error instanceof Error ? error.message : String(error) });
    });
    this.publishStatus(deviceId);
    if (this.watchers.get(deviceId)?.size) this.live.get(deviceId)?.connection.setVideo(true, this.videoFps(deviceId));
  }

  /** The first watcher turns the camera on. Throws HttpError when the device cannot stream. */
  watchVideo(deviceId: string, watcherId: string, actor: string): void {
    const live = this.live.get(deviceId);
    if (!this.getDevice(deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    if (!live) throw new HttpError(409, "device_offline", `Device "${deviceId}" is offline`);
    if (!this.capabilities(deviceId)?.video) throw new HttpError(400, "invalid_command", "This device has no camera");

    const set = this.watchers.get(deviceId) ?? new Set<string>();
    const wasIdle = set.size === 0;
    set.add(watcherId);
    this.watchers.set(deviceId, set);
    log("video.watch", { actor, deviceId });
    if (wasIdle) live.connection.setVideo(true, this.videoFps(deviceId));
  }

  /** The last watcher leaving turns the camera off. */
  unwatchVideo(deviceId: string, watcherId: string): void {
    const set = this.watchers.get(deviceId);
    if (!set?.delete(watcherId)) return;
    if (set.size > 0) return;
    this.watchers.delete(deviceId);
    this.lastFrameAt.delete(deviceId);
    this.live.get(deviceId)?.connection.setVideo(false, 0);
  }

  /** For a console socket that closed: it can no longer ask to stop. */
  dropWatcher(watcherId: string): void {
    for (const deviceId of [...this.watchers.keys()]) this.unwatchVideo(deviceId, watcherId);
  }

  onVideoFrame(deviceId: string, data: string): void {
    if (!this.watchers.get(deviceId)?.size) return; // nobody asked, a late frame after video.stop
    // The browser shows this as image/jpeg. Refuse anything else a misbehaving device might send.
    if (!data.startsWith(JPEG_BASE64_PREFIX)) return;
    const now = Date.now();
    const minGapMs = (1000 / this.videoFps(deviceId)) * VIDEO_RATE_SLACK;
    if (now - (this.lastFrameAt.get(deviceId) ?? 0) < minGapMs) return;
    this.lastFrameAt.set(deviceId, now);
    this.publish({ type: "video.frame", deviceId, at: new Date(now).toISOString(), data });
  }

  private videoFps(deviceId: string): number {
    return Math.min(DEFAULT_VIDEO_FPS, this.capabilities(deviceId)?.video?.maxFps ?? DEFAULT_VIDEO_FPS);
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
  submit(deviceId: string, request: CommandRequest, user: CommandingUser, requestId?: string): CommandRecord {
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
    this.takeControl(deviceId, user); // before the command, so the device knows who it comes from
    const sent = live.connection.sendCommand({ commandId: record.id, action: request.action, params: request.params, direct: isDirect });
    if (!sent) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);

    // Direct actions are applied but never recorded, see ADR 0001.
    if (isDirect) return { ...record, status: "succeeded" };

    log("command", { actor: user.username, deviceId, action: request.action });
    this.commands.set(deviceId, [record, ...this.commandsFor(deviceId)].slice(0, MAX_COMMANDS_PER_DEVICE));
    this.publish({ type: "command.update", requestId, command: { ...record } });
    this.timers.set(record.id, setTimeout(() => this.update(record, "failed", "No answer from the device"), this.orderTimeoutMs));
    return { ...record };
  }

  /** Marks the user as in control of the device, until no command arrives for a while. */
  private takeControl(deviceId: string, user: CommandingUser): void {
    const controller: Controller = { active: true, userName: user.displayName.slice(0, MAX_CONTROLLER_NAME), role: user.role };
    const held = this.controllers.get(deviceId);
    clearTimeout(held?.idleTimer);
    this.controllers.set(deviceId, { controller, idleTimer: this.startIdleTimer(deviceId) });
    if (held?.controller.userName === controller.userName && held.controller.role === controller.role) return;
    log("control.taken", { actor: user.username, deviceId });
    this.live.get(deviceId)?.connection.setController(controller);
  }

  private startIdleTimer(deviceId: string): NodeJS.Timeout {
    return setTimeout(() => this.releaseControlIfIdle(deviceId), this.controlIdleMs).unref();
  }

  private releaseControlIfIdle(deviceId: string): void {
    const held = this.controllers.get(deviceId);
    if (!held) return;
    // A long order is still the operator acting on the robot.
    const isBusy = this.commandsFor(deviceId).some((record) => record.status === "accepted" || record.status === "running");
    if (isBusy) {
      held.idleTimer = this.startIdleTimer(deviceId);
      return;
    }
    this.controllers.delete(deviceId);
    log("control.released", { deviceId });
    this.live.get(deviceId)?.connection.setController({ ...held.controller, active: false });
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
