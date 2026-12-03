import { randomUUID } from "node:crypto";
import {
  validateCommand,
  type AudioSpec,
  type Capabilities,
  type CommandRecord,
  type CommandRequest,
  type ConnectionEvent,
  type Device,
  type Role,
  type ServerMessage,
  type SessionUser,
  type TelemetrySample,
} from "@ctos/contract";
import type { DeviceMessage } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";
import { isAudioData, splitClip } from "../audio/pcm.js";
import { log } from "../log.js";
import { H264Assembler } from "./h264Assembler.js";
import { SlidingWindowLimiter } from "./limiter.js";
import { splitScreenImage } from "./screenImage.js";
import type { DeviceRegistry } from "./registry.js";

const LOW_BATTERY_PERCENT = 20;
const MAX_COMMANDS_PER_DEVICE = 50;
const DEFAULT_CONTROL_IDLE_MS = 30_000;
const MAX_CONTROLLER_NAME = 64;
/** A picture on the screen keeps control, but not for ever: its sender may have walked away. */
const SCREEN_IMAGE_HOLD_MS = 10 * 60_000;
const MAX_CONNECTION_EVENTS = 20;
/** Sound travels in pieces of about 100 ms, so this leaves room for a burst after a network stall. */
const MAX_AUDIO_PIECES_PER_SECOND = 30;
const DEFAULT_ORDER_TIMEOUT_MS = 30_000;
const MAX_JPEG_FPS = 10;
const MAX_H264_FPS = 30;
/** JPEG frames arriving faster than the agreed rate (plus a little slack for jitter) are dropped. */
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
  /** Sends a picture for the screen in parts, or removes it when parts is null. */
  setScreenImage(parts: string[] | null): boolean;
  /** Sends a piece of live speech. */
  sendSpeech(data: string): boolean;
  /** Sends a clip to play in parts, or stops all playback when parts is null. */
  setClip(parts: string[] | null): boolean;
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

interface HeldControl {
  controller: Controller;
  idleTimer: NodeJS.Timeout;
  /** Control is not released before these times, while a picture is shown or a clip plays. */
  imageUntil: number;
  clipUntil: number;
}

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
  private readonly assemblers = new Map<string, H264Assembler>();

  private readonly connectionLogs = new Map<string, ConnectionEvent[]>();

  private readonly controllers = new Map<string, HeldControl>();
  private readonly heardPieces = new SlidingWindowLimiter(MAX_AUDIO_PIECES_PER_SECOND, 1000);
  private readonly spokenPieces = new SlidingWindowLimiter(MAX_AUDIO_PIECES_PER_SECOND, 1000);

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
    const { actions, video, screen, audio } = record;
    return { deviceId, protocol: record.protocol ?? "unknown", actions, video, screen, audio };
  }

  commandsFor(deviceId: string): CommandRecord[] {
    return this.commands.get(deviceId) ?? [];
  }

  /** A newer connection replaces the older one, which is closed with 4409. */
  attach(deviceId: string, connection: DeviceConnection): void {
    const previous = this.live.get(deviceId);
    this.live.set(deviceId, { connection, batteryPercent: previous?.batteryPercent ?? 0, lastSeen: new Date().toISOString() });
    if (previous) previous.connection.close(REPLACED_CLOSE_CODE);
    else this.recordConnection(deviceId, true);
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
    this.assemblers.delete(deviceId); // a half received picture will never be completed
    this.recordConnection(deviceId, false);
    const held = this.controllers.get(deviceId);
    if (held) held.imageUntil = held.clipUntil = 0; // the device lost the picture and clip with the connection
    this.failOpenCommands(deviceId, "The device disconnected");
    this.publishStatus(deviceId);
  }

  revoke(deviceId: string): void {
    this.live.get(deviceId)?.connection.close(REVOKED_CLOSE_CODE);
  }

  onCapabilities(deviceId: string, report: Payload<"capabilities.report">): void {
    this.registry.saveCapabilities(deviceId, report).catch((error: unknown) => {
      log("database.error", { deviceId, cause: error instanceof Error ? error.message : String(error) });
    });
    this.publishStatus(deviceId);
    if (this.watchers.get(deviceId)?.size) this.live.get(deviceId)?.connection.setVideo(true, this.videoFps(deviceId));
  }

  /**
   * The first watcher turns the camera on. On an H.264 stream every later one repeats the request,
   * which makes the device send a key picture. Throws HttpError when the device cannot stream.
   */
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
    if (wasIdle || this.isH264(deviceId)) live.connection.setVideo(true, this.videoFps(deviceId));
  }

  /** The last watcher leaving turns the camera off. */
  unwatchVideo(deviceId: string, watcherId: string): void {
    const set = this.watchers.get(deviceId);
    if (!set?.delete(watcherId)) return;
    if (set.size > 0) return;
    this.watchers.delete(deviceId);
    this.lastFrameAt.delete(deviceId);
    this.assemblers.delete(deviceId);
    this.live.get(deviceId)?.connection.setVideo(false, 0);
  }

  /** For a console socket that closed: it can no longer ask to stop. */
  dropWatcher(watcherId: string): void {
    for (const deviceId of [...this.watchers.keys()]) this.unwatchVideo(deviceId, watcherId);
  }

  onVideoFrame(deviceId: string, frame: Payload<"video.frame">): void {
    if (!this.watchers.get(deviceId)?.size) return; // nobody asked, a late frame after video.stop
    if (this.isH264(deviceId)) this.onH264Part(deviceId, frame);
    else this.onJpeg(deviceId, frame.data);
  }

  private onH264Part(deviceId: string, frame: Payload<"video.frame">): void {
    const assembler = this.assemblers.get(deviceId) ?? new H264Assembler(this.videoFps(deviceId));
    this.assemblers.set(deviceId, assembler);
    const picture = assembler.push({ data: frame.data, key: frame.key ?? false, end: frame.end ?? true });
    if (picture) this.publish({ type: "video.frame", deviceId, at: new Date().toISOString(), ...picture });
  }

  private onJpeg(deviceId: string, data: string): void {
    // The browser shows this as image/jpeg. Refuse anything else a misbehaving device might send.
    if (!data.startsWith(JPEG_BASE64_PREFIX)) return;
    const now = Date.now();
    const minGapMs = (1000 / this.videoFps(deviceId)) * VIDEO_RATE_SLACK;
    if (now - (this.lastFrameAt.get(deviceId) ?? 0) < minGapMs) return;
    this.lastFrameAt.set(deviceId, now);
    this.publish({ type: "video.frame", deviceId, at: new Date(now).toISOString(), data });
  }

  private isH264(deviceId: string): boolean {
    return this.capabilities(deviceId)?.video?.codec === "h264";
  }

  private videoFps(deviceId: string): number {
    const limit = this.isH264(deviceId) ? MAX_H264_FPS : MAX_JPEG_FPS;
    return Math.min(limit, this.capabilities(deviceId)?.video?.maxFps ?? limit);
  }

  /** What the microphone of a watched device hears goes to the consoles watching it. */
  onAudioFrame(deviceId: string, frame: Payload<"audio.frame">): void {
    if (!this.watchers.get(deviceId)?.size || !this.capabilities(deviceId)?.audio) return;
    if (!this.heardPieces.allow(deviceId)) return;
    this.publish({ type: "audio.frame", deviceId, data: frame.data });
  }

  /** Plays a piece of the operator's speech on the device, which takes control. Throws HttpError. */
  talk(deviceId: string, data: unknown, user: CommandingUser): void {
    const { live } = this.requireAudio(deviceId);
    if (!isAudioData(data)) throw new HttpError(400, "invalid_command", "Speech must be base64 PCM");
    if (!this.spokenPieces.allow(deviceId)) return; // late pieces are worth less than a short gap
    if (!this.controllers.has(deviceId)) log("audio.talk", { actor: user.username, deviceId });
    this.takeControl(deviceId, user);
    if (!live.connection.sendSpeech(data)) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);
  }

  /** Plays a soundboard clip on the device, which takes control. Throws HttpError. */
  playClip(deviceId: string, clip: { id: string; data: string; durationMs: number }, user: CommandingUser): void {
    const { live, audio } = this.requireAudio(deviceId);
    const parts = splitClip(clip.data, audio);
    this.takeControl(deviceId, user);
    if (!live.connection.setClip(parts)) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);
    this.controllers.get(deviceId)!.clipUntil = Date.now() + clip.durationMs;
    log("audio.clip", { actor: user.username, deviceId, soundId: clip.id });
  }

  stopAudio(deviceId: string, user: CommandingUser): void {
    const { live } = this.requireAudio(deviceId);
    this.takeControl(deviceId, user);
    if (!live.connection.setClip(null)) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);
    this.controllers.get(deviceId)!.clipUntil = 0;
  }

  private requireAudio(deviceId: string): { live: LiveDevice; audio: AudioSpec } {
    const live = this.requireLive(deviceId);
    const audio = this.capabilities(deviceId)?.audio;
    if (!audio) throw new HttpError(400, "invalid_command", "This device has no microphone and speaker");
    return { live, audio };
  }

  private requireLive(deviceId: string): LiveDevice {
    if (!this.getDevice(deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    const live = this.live.get(deviceId);
    if (!live) throw new HttpError(409, "device_offline", `Device "${deviceId}" is offline`);
    return live;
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

  /** Shows a JPEG on the screen of the device, which takes control. Throws HttpError. */
  showImage(deviceId: string, data: string, user: CommandingUser): void {
    const { live, maxImageBytes } = this.requireScreen(deviceId);
    const parts = splitScreenImage(data, maxImageBytes);
    this.takeControl(deviceId, user); // before the picture, so the device accepts it and knows the sender
    if (!live.connection.setScreenImage(parts)) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);
    this.controllers.get(deviceId)!.imageUntil = Date.now() + SCREEN_IMAGE_HOLD_MS;
    log("screen.image", { actor: user.username, deviceId });
  }

  clearImage(deviceId: string, user: CommandingUser): void {
    const { live } = this.requireScreen(deviceId);
    this.takeControl(deviceId, user);
    if (!live.connection.setScreenImage(null)) throw new HttpError(409, "device_offline", `Device "${deviceId}" is not reachable`);
    this.controllers.get(deviceId)!.imageUntil = 0;
    log("screen.clear", { actor: user.username, deviceId });
  }

  private requireScreen(deviceId: string): { live: LiveDevice; maxImageBytes: number } {
    const live = this.requireLive(deviceId);
    const screen = this.capabilities(deviceId)?.screen;
    if (!screen) throw new HttpError(400, "invalid_command", "This device cannot show pictures");
    return { live, maxImageBytes: screen.maxImageBytes };
  }

  /** Marks the user as in control of the device, until no command arrives for a while. */
  private takeControl(deviceId: string, user: CommandingUser): void {
    const controller: Controller = { active: true, userName: user.displayName.slice(0, MAX_CONTROLLER_NAME), role: user.role };
    const held = this.controllers.get(deviceId);
    clearTimeout(held?.idleTimer);
    const isSameController = held?.controller.userName === controller.userName && held.controller.role === controller.role;
    // The device drops the picture when somebody else takes over, so it no longer holds control.
    const imageUntil = isSameController ? held!.imageUntil : 0;
    const clipUntil = isSameController ? held!.clipUntil : 0;
    this.controllers.set(deviceId, { controller, idleTimer: this.startIdleTimer(deviceId), imageUntil, clipUntil });
    if (isSameController) return;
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
    if (isBusy || Date.now() < Math.max(held.imageUntil, held.clipUntil)) {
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
      connectionLog: this.connectionLogs.get(deviceId) ?? [],
    };
  }

  private recordConnection(deviceId: string, isConnected: boolean): void {
    const event = { at: new Date().toISOString(), isConnected };
    this.connectionLogs.set(deviceId, [event, ...(this.connectionLogs.get(deviceId) ?? [])].slice(0, MAX_CONNECTION_EVENTS));
  }

  private publishStatus(deviceId: string): void {
    const device = this.toDevice(deviceId);
    if (device) this.publish({ type: "device.status", device });
  }

  private publish(message: ServerMessage): void {
    for (const listener of this.listeners) listener(message);
  }
}
