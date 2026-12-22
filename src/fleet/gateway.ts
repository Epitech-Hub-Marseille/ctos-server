import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import type { WebSocket, WebSocketServer } from "ws";
import {
  ChannelError, CloseCode, HANDSHAKE_TIMEOUT_MS, LINK_VERSION, MAX_FRAME_BYTES, MAX_MISSED_PONGS, PING_INTERVAL_MS,
  ServerHandshake, parseAuth, parseDeviceMessage, parseHello, type DeviceMessage, type SecureChannel,
} from "@ctos/contract/link";
import { log } from "../log.js";
import type { MapPlan } from "../campus/mapPlan.js";
import type { AiRequests } from "../messages/aiRequests.js";
import type { MaintenanceCodes } from "../people/maintenanceCodes.js";
import type { PeopleService } from "../people/peopleService.js";
import type { RecognitionService } from "../recognition/recognitionService.js";
import type { Controller, DeviceFrame, FleetService, DeviceConnection } from "./fleet.js";
import { SlidingWindowLimiter } from "./limiter.js";
import type { DeviceRegistry } from "./registry.js";


/**
 * Address of the device. Behind N trusted proxies it is the Nth entry from the right of X-Forwarded-For,
 * entries further left are written by the client and cannot be trusted.
 */
export function clientAddress(request: IncomingMessage, trustProxyHops: number): string {
  const direct = request.socket.remoteAddress ?? "unknown";
  if (trustProxyHops === 0) return direct;
  const forwarded = String(request.headers["x-forwarded-for"] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  return forwarded[forwarded.length - trustProxyHops] ?? direct;
}

interface GatewayOptions {
  wss: WebSocketServer;
  registry: DeviceRegistry;
  fleet: FleetService;
  people: PeopleService;
  recognition: RecognitionService;
  /** The wake-up button of a robot. */
  aiRequests: AiRequests;
  /** The map for the screen of a robot, read each time one connects. */
  plan: () => MapPlan;
  /** The codes that open the preferences of a robot. */
  maintenance: MaintenanceCodes;
  /** Sends the emergency of the server to a device that just connected. */
  emergencyState: (deviceId: string) => void;
  serverPrivateKey: string;
  trustProxyHops: number;
  handshakesPerMinute: number;
}

/**
 * Device endpoint. Runs the signed key exchange from ADR 0002, then exchanges encrypted frames.
 * Every failure before the session is ready closes with 4401 so a probe learns nothing.
 */
export function attachDeviceGateway({ wss, registry, fleet, people, recognition, aiRequests, plan, maintenance, emergencyState, serverPrivateKey, trustProxyHops, handshakesPerMinute }: GatewayOptions): void {
  const limiter = new SlidingWindowLimiter(handshakesPerMinute, 60_000);

  wss.on("connection", (socket: WebSocket, request: IncomingMessage) => {
    const address = clientAddress(request, trustProxyHops);
    if (!limiter.allow(address)) return socket.close(CloseCode.RateLimited);
    new DeviceSession(socket, address, registry, fleet, people, recognition, aiRequests, plan, maintenance, emergencyState, serverPrivateKey).start();
  });
}

class DeviceSession implements DeviceConnection {
  private readonly handshake: ServerHandshake;
  private channel: SecureChannel | null = null;
  private deviceId: string | null = null;
  private sendSeq = 0;
  private receiveSeq = 0;
  private missedPongs = 0;
  private pingSentAt = 0;
  /** Time the latest ping took to come back, unknown until the first answer. */
  private roundTripMs: number | null = null;
  private pingTimer: NodeJS.Timeout | undefined;
  private handshakeTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly socket: WebSocket,
    private readonly address: string,
    private readonly registry: DeviceRegistry,
    private readonly fleet: FleetService,
    private readonly people: PeopleService,
    private readonly recognition: RecognitionService,
    private readonly aiRequests: AiRequests,
    private readonly plan: () => MapPlan,
    private readonly maintenance: MaintenanceCodes,
    private readonly emergencyState: (deviceId: string) => void,
    serverPrivateKey: string,
  ) {
    this.handshake = new ServerHandshake(serverPrivateKey);
  }

  start(): void {
    this.handshakeTimer = setTimeout(() => this.socket.close(CloseCode.HandshakeTimeout), HANDSHAKE_TIMEOUT_MS);
    this.socket.on("message", (data, isBinary) => this.onMessage(data as Buffer, isBinary));
    this.socket.on("pong", () => this.onPong());
    this.socket.on("close", () => this.onClose());
    this.socket.on("error", () => undefined); // close follows
  }

  sendCommand(payload: { commandId: string; action: string; params: Record<string, string | number | boolean>; direct: boolean }): boolean {
    return this.sendFrame({ type: "command", payload });
  }

  setController(controller: Controller): void {
    this.sendFrame({ type: "session.controller", payload: controller });
  }

  setVideo(streaming: boolean, fps: number): boolean {
    return streaming
      ? this.sendFrame({ type: "video.start", payload: { fps } })
      : this.sendFrame({ type: "video.stop", payload: {} });
  }

  setScreenImage(parts: string[] | null): boolean {
    if (!parts) return this.sendFrame({ type: "screen.clear", payload: {} });
    return parts.every((data, index) => this.sendFrame({ type: "screen.image", payload: { data, end: index === parts.length - 1 } }));
  }

  sendSpeech(data: string): boolean {
    return this.sendFrame({ type: "audio.talk", payload: { data } });
  }

  setClip(parts: string[] | null): boolean {
    if (!parts) return this.sendFrame({ type: "audio.stop", payload: {} });
    return parts.every((data, index) => this.sendFrame({ type: "audio.clip", payload: { data, end: index === parts.length - 1 } }));
  }

  close(code: number): void {
    this.socket.close(code);
  }

  private onMessage(data: Buffer, isBinary: boolean): void {
    try {
      if (data.length > MAX_FRAME_BYTES) return this.socket.close(1009);
      if (!this.channel) return this.onHandshakeMessage(data, isBinary);
      if (!isBinary) return this.socket.close(CloseCode.ProtocolError);
      this.onEncryptedFrame(data);
    } catch (error) {
      const code = error instanceof ChannelError ? CloseCode.ProtocolError : CloseCode.AuthFailed;
      log("device.rejected", { address: this.address, deviceId: this.deviceId, reason: error instanceof Error ? error.message : "unknown" });
      this.socket.close(code);
    }
  }

  private onHandshakeMessage(data: Buffer, isBinary: boolean): void {
    if (isBinary) throw new Error("binary frame during handshake");
    if (!this.deviceId) {
      const hello = parseHello(data);
      if (!hello.ok) throw new Error(`bad hello: ${hello.error}`);
      this.deviceId = hello.message.deviceId;
      this.socket.send(JSON.stringify(this.handshake.onHello(hello.message)));
      return;
    }
    const auth = parseAuth(data);
    if (!auth.ok) throw new Error(`bad auth: ${auth.error}`);
    // Unknown, pending, denied and revoked devices all give null and fail exactly like a bad signature.
    this.channel = this.handshake.onAuth(auth.message, this.registry.activePublicKey(this.deviceId));
    clearTimeout(this.handshakeTimer);
    this.pingTimer = setInterval(() => this.ping(), PING_INTERVAL_MS);

    this.fleet.attach(this.deviceId, this);
    log("device.connected", { deviceId: this.deviceId, address: this.address });
    this.sendFrame({ type: "session.ready", payload: { serverTime: Date.now() } });
    this.sendFrame({ type: "map.plan", payload: this.plan() });
    this.emergencyState(this.deviceId);
    this.ping(); // so the first round trip time does not take a whole interval
  }

  private onEncryptedFrame(data: Buffer): void {
    const plain = this.requireChannel().decrypt(data);
    const parsed = parseDeviceMessage(plain);
    if (!parsed.ok) throw new ChannelError(`bad frame: ${parsed.error}`);
    if (parsed.message.seq !== ++this.receiveSeq) throw new ChannelError("out of sequence frame");
    this.dispatch(this.deviceId!, parsed.message);
  }

  private dispatch(deviceId: string, message: DeviceMessage): void {
    if (message.type === "capabilities.report") this.fleet.onCapabilities(deviceId, message.payload);
    else if (message.type === "telemetry") this.fleet.onTelemetry(deviceId, this.withRoundTrip(message.payload));
    else if (message.type === "video.frame") this.fleet.onVideoFrame(deviceId, message.payload);
    else if (message.type === "audio.frame") this.fleet.onAudioFrame(deviceId, message.payload);
    else if (message.type === "face.picture") this.recognition.onPicturePart(deviceId, message.payload);
    else if (message.type === "maintenance.verify") {
      this.maintenance.check(deviceId, message.payload.code)
        .then((outcome) => this.sendFrame({ type: "maintenance.checked", payload: outcome }))
        .catch((error: unknown) => log("database.error", { deviceId, cause: String(error) }));
    }
    else if (message.type === "ai.request") {
      const outcome = this.aiRequests.request(deviceId, message.payload.note);
      log("ai.requested", { deviceId, status: outcome.status });
      this.sendFrame({ type: "ai.requested", payload: outcome });
    }
    else if (message.type === "people.enrolment") {
      this.people.onEnrolment(deviceId, message.payload).catch((error: unknown) => log("database.error", { deviceId, cause: String(error) }));
    }
    else this.fleet.onCommandResult(deviceId, message.payload);
  }

  private withRoundTrip<T extends { metrics: Record<string, number | string> }>(telemetry: T): T {
    if (this.roundTripMs === null) return telemetry;
    return { ...telemetry, metrics: { ...telemetry.metrics, linkRoundTripMs: this.roundTripMs } };
  }

  private onPong(): void {
    this.missedPongs = 0;
    if (this.pingSentAt) this.roundTripMs = Date.now() - this.pingSentAt;
    this.pingSentAt = 0;
  }

  sendFrame(frame: DeviceFrame): boolean {
    if (!this.channel || this.socket.readyState !== this.socket.OPEN) return false;
    const envelope = { v: LINK_VERSION, id: randomUUID(), ts: Date.now(), seq: ++this.sendSeq, ...frame };
    this.socket.send(this.channel.encrypt(JSON.stringify(envelope)));
    return true;
  }

  private ping(): void {
    if (this.missedPongs >= MAX_MISSED_PONGS) return this.socket.close(CloseCode.PingTimeout);
    this.missedPongs++;
    this.pingSentAt = Date.now();
    this.socket.ping();
  }

  private requireChannel(): SecureChannel {
    if (!this.channel) throw new Error("no channel");
    return this.channel;
  }

  private onClose(): void {
    clearTimeout(this.handshakeTimer);
    clearInterval(this.pingTimer);
    if (this.deviceId && this.channel) {
      this.fleet.detach(this.deviceId, this);
      log("device.disconnected", { deviceId: this.deviceId });
    }
  }
}
