import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import dgram from "node:dgram";
import type { ServerMessage } from "@ctos/contract";
import { RTCRtpCodecParameters, type RtpPacket } from "werift";
import { log } from "../log.js";

/** A packet of VP8 video, as it goes to a screen. */
export type VideoPacket = RtpPacket | Buffer;

/**
 * A source of real video for the screens of the campus: VP8 in RTP packets, which every browser plays and which can be passed on
 * to any number of screens without being decoded again. A screen that joins late asks for a key picture.
 */
export interface VideoFeed {
  subscribe(listener: (packet: VideoPacket) => void): () => void;
  /** Asks the source for a key picture, so a screen that just joined (or lost one) can start. */
  requestKeyframe(): void;
  /** Whether packets are arriving right now. A source that cannot say is taken as flowing. */
  flowing?(): boolean;
}

class Listeners {
  private readonly all = new Set<(packet: VideoPacket) => void>();
  add(listener: (packet: VideoPacket) => void): () => void {
    this.all.add(listener);
    return () => this.all.delete(listener);
  }
  emit(packet: VideoPacket): void {
    for (const listener of this.all) listener(packet);
  }
  get size(): number {
    return this.all.size;
  }
}

/** The widest picture that is sent on. A wider one is made smaller: nothing on a campus screen needs more. */
const MAX_WIDTH = 1280;
/** The start of every WebM file. */
const EBML_HEADER = 0x1a45dfa3;
/** A screen keeps up to full HD, so small text stays readable. */
const SCREEN_MAX_WIDTH = 1920;
/** A key picture every second, so a screen that joins or loses a packet is back in at most a second. */
const KEYFRAME_SECONDS = 1;

/**
 * The video of a robot or a camera. The device sends H.264 (or JPEG), which ffmpeg turns into VP8 and cuts into RTP packets; they come
 * back over a socket on this machine only. The picture is not scaled up and its timing is the time it arrived at, so a slow
 * link makes a slow video, never a video that runs fast or slow.
 */
export class DeviceVideoFeed implements VideoFeed {
  private readonly listeners = new Listeners();
  private process: ChildProcessWithoutNullStreams | null = null;
  private socket: dgram.Socket | null = null;
  private codec: "h264" | "mjpeg" | "webm" | null = null;
  private starting = false;
  /** What arrived while ffmpeg was starting. It begins with the key picture, so it must not be lost. */
  private waiting: Buffer[] = [];

  constructor(private readonly deviceId: string, private readonly launch: typeof spawn = spawn) {}

  subscribe(listener: (packet: VideoPacket) => void): () => void {
    return this.listeners.add(listener);
  }

  /** The encoder makes its own key pictures every second; a joiner waits at most that long. */
  requestKeyframe(): void {}

  /** One message of the video of the device. H.264 can only be joined at a key picture. */
  onMessage(message: Extract<ServerMessage, { type: "video.frame" }>): void {
    const codec = message.key === undefined ? "mjpeg" : "h264";
    this.feed(codec, Buffer.from(message.data, "base64"), codec === "mjpeg" || message.key === true);
  }

  /**
   * A piece of a recording of a screen, as the browser's MediaRecorder cuts it (WebM, VP8). A recording begins with a header; a piece
   * that begins with one is a new recording, so the encoder starts again for it, and pieces of a recording we missed the start of are dropped.
   */
  onRecording(bytes: Buffer): void {
    const header = bytes.length >= 4 && bytes.readUInt32BE(0) === EBML_HEADER;
    if (header) log("campus.recording_started", { deviceId: this.deviceId, bytes: bytes.length });
    if (header && this.process) this.stop();
    this.feed("webm", bytes, header);
  }

  private feed(codec: "h264" | "mjpeg" | "webm", bytes: Buffer, canStart: boolean): void {
    if (this.codec && this.codec !== codec) this.stop();
    if (!this.process) {
      if (!canStart && !this.starting) return;
      this.waiting.push(bytes);
      void this.start(codec);
      return;
    }
    const stdin = this.process.stdin;
    if (stdin.writable && stdin.writableLength < 4 * 1024 * 1024) stdin.write(bytes);
  }

  stop(): void {
    this.process?.stdin.destroy();
    this.process?.kill("SIGKILL");
    this.process = null;
    this.socket?.close();
    this.socket = null;
    this.codec = null;
    this.waiting = [];
  }

  private async start(codec: "h264" | "mjpeg" | "webm"): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    this.codec = codec;
    const socket = dgram.createSocket("udp4");
    socket.on("message", (packet) => this.listeners.emit(packet));
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    this.socket = socket;
    const port = (socket.address() as { port: number }).port;
    // A screen is read, not watched: it gets the width it came in, more bits and the encoder's mode for screen content.
    const screen = codec === "webm";
    const input = screen
      ? ["-probesize", "65536", "-analyzeduration", "0", "-f", "matroska", "-i", "pipe:0"]
      : ["-use_wallclock_as_timestamps", "1", "-probesize", "4096", "-analyzeduration", "0", "-f", codec, "-i", "pipe:0"];
    const quality = screen
      ? ["-threads", "4", "-cpu-used", "6", "-b:v", "5000k", "-maxrate", "8000k", "-bufsize", "2000k", "-crf", "10", "-tune-content", "screen"]
      : ["-threads", "2", "-cpu-used", "8", "-b:v", "1500k", "-crf", "20"];
    const child = this.launch("ffmpeg", [
      "-loglevel", "error",
      ...input,
      "-an", "-vf", `scale='min(${screen ? SCREEN_MAX_WIDTH : MAX_WIDTH},iw)':-2`,
      "-c:v", "libvpx", "-deadline", "realtime", ...quality,
      "-g", "60", "-force_key_frames", `expr:gte(t,n_forced*${KEYFRAME_SECONDS})`,
      "-fps_mode", "passthrough", "-f", "rtp", "-pkt_size", "1200", "-payload_type", "96", `rtp://127.0.0.1:${port}`,
    ], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.on("data", () => undefined);
    child.stderr.on("data", (chunk: Buffer) => log("campus.video_ffmpeg", { deviceId: this.deviceId, message: chunk.toString().slice(0, 200) }));
    child.stdin.on("error", () => undefined);
    child.on("exit", () => {
      if (this.process === child) this.stop();
    });
    this.process = child;
    this.starting = false;
    for (const bytes of this.waiting.splice(0)) child.stdin.write(bytes);
  }
}

/**
 * The video of somebody's screen. The console records it (WebM, VP8) and posts the pieces, which is plain HTTP and so works from any
 * computer, however the UDP ports of this machine are reached. ffmpeg turns the recording into VP8 packets again, with a key picture every
 * second, and the packets go to every screen with a direct link.
 */
export class ScreenShareFeed implements VideoFeed {
  private readonly listeners = new Listeners();
  private readonly transcoder: DeviceVideoFeed;
  private lastPacketAt = 0;
  private packets = 0;

  constructor(launch: typeof spawn = spawn) {
    this.transcoder = new DeviceVideoFeed("screenshare", launch);
    this.transcoder.subscribe((packet) => {
      this.lastPacketAt = Date.now();
      if (this.packets++ % 1000 === 0) log("campus.screenshare_video", { packets: this.packets });
      this.listeners.emit(packet);
    });
  }

  subscribe(listener: (packet: VideoPacket) => void): () => void {
    return this.listeners.add(listener);
  }

  /** The encoder makes a key picture every second, so a screen that joins waits that long at most. */
  requestKeyframe(): void {}

  /** "Video" is claimed only for packets seen in the last two seconds, so a share that is not arriving leaves the pictures going. */
  flowing(): boolean {
    return Date.now() - this.lastPacketAt < 2000;
  }

  /** The next piece of the recording. */
  push(bytes: Buffer): void {
    this.transcoder.onRecording(bytes);
  }

  close(): void {
    this.transcoder.stop();
  }
}

/** VP8 is the one video codec every browser has, with picture-loss feedback so a screen can ask for a key picture. */
export function vp8(): RTCRtpCodecParameters {
  return new RTCRtpCodecParameters({
    mimeType: "video/VP8",
    clockRate: 90000,
    rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }, { type: "goog-remb" }],
  });
}

/** The video feeds of the devices that are being cast, one for each device whatever the number of casts. */
export class DeviceFeeds {
  private readonly feeds = new Map<string, { feed: DeviceVideoFeed; users: number }>();

  /** Takes the feed of a device (making it if it is the first use). Give it back with `release`. */
  take(deviceId: string): VideoFeed {
    const entry = this.feeds.get(deviceId) ?? { feed: new DeviceVideoFeed(deviceId), users: 0 };
    entry.users++;
    this.feeds.set(deviceId, entry);
    return entry.feed;
  }

  release(deviceId: string): void {
    const entry = this.feeds.get(deviceId);
    if (!entry || --entry.users > 0) return;
    entry.feed.stop();
    this.feeds.delete(deviceId);
  }

  /** Called for every message of the fleet. */
  onMessage(message: ServerMessage): void {
    if (message.type === "video.frame") this.feeds.get(message.deviceId)?.feed.onMessage(message);
  }
}
