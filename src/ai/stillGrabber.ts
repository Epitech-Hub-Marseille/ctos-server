import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ServerMessage } from "@ctos/contract";
import { log } from "../log.js";

const STILLS_PER_SECOND = 30;
const STILL_WIDTH = 640;
const JPEG_START = Buffer.from([0xff, 0xd8]);
const JPEG_END = Buffer.from([0xff, 0xd9]);
/** Behind this much unread output the decoder cannot keep up, so it is stopped and started again at the next key picture. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

export type StillSink = (deviceId: string, jpegBase64: string) => void;
type Spawn = (command: string, args: string[]) => ChildProcessWithoutNullStreams;

interface Decoder {
  process: ChildProcessWithoutNullStreams;
  pending: Buffer;
}

/**
 * Turns the video of devices an AI looks at into JPEG stills (decision 0020). A JPEG stream passes
 * through, an H.264 one goes through ffmpeg, which keeps up to 30 pictures a second at a width of 640, the rate of the robot camera, so a person
 * watching the visual shell sees live video. An AI only reads the latest picture when it asks.
 */
export class StillGrabber {
  private readonly wanted = new Set<string>();
  private readonly decoders = new Map<string, Decoder>();
  private readonly lastJpegAt = new Map<string, number>();

  constructor(
    private readonly sink: StillSink,
    private readonly launch: Spawn = (command, args) => spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] }),
    private readonly now: () => number = Date.now,
  ) {}

  /** Devices a cast of a campus screen holds on to: an AI that is done looking must not take their pictures away. */
  private readonly held = new Map<string, number>();

  want(deviceId: string): void {
    this.wanted.add(deviceId);
  }

  hold(deviceId: string): void {
    this.held.set(deviceId, (this.held.get(deviceId) ?? 0) + 1);
    this.wanted.add(deviceId);
  }

  unhold(deviceId: string): void {
    const left = (this.held.get(deviceId) ?? 1) - 1;
    if (left > 0) this.held.set(deviceId, left);
    else {
      this.held.delete(deviceId);
      this.release(deviceId, true);
    }
  }

  release(deviceId: string, force = false): void {
    if (!force && (this.held.get(deviceId) ?? 0) > 0) return;
    this.wanted.delete(deviceId);
    this.lastJpegAt.delete(deviceId);
    this.stopDecoder(deviceId);
  }

  /** Called for every message of the fleet, takes the video of the devices wanted. */
  onMessage(message: ServerMessage): void {
    if (message.type !== "video.frame" || !this.wanted.has(message.deviceId)) return;
    if (message.key === undefined) this.onJpeg(message.deviceId, message.data);
    else this.onH264(message.deviceId, message.data, message.key);
  }

  private onJpeg(deviceId: string, data: string): void {
    const gapMs = 1000 / STILLS_PER_SECOND;
    if (this.now() - (this.lastJpegAt.get(deviceId) ?? 0) < gapMs) return;
    this.lastJpegAt.set(deviceId, this.now());
    this.sink(deviceId, data);
  }

  private onH264(deviceId: string, data: string, isKey: boolean): void {
    let decoder = this.decoders.get(deviceId);
    if (!decoder) {
      if (!isKey) return; // a decoder can only begin at a key picture
      decoder = this.startDecoder(deviceId);
    }
    if (decoder.process.stdin.writable && decoder.process.stdout.readableLength < MAX_BUFFERED_BYTES) {
      decoder.process.stdin.write(Buffer.from(data, "base64"));
    } else {
      this.stopDecoder(deviceId);
    }
  }

  private startDecoder(deviceId: string): Decoder {
    const process = this.launch("ffmpeg", [
      "-loglevel", "error",
      // A live stream must not be probed for seconds, the stream always starts at a key picture with its parameter sets.
      "-probesize", "32768", "-analyzeduration", "0", "-f", "h264", "-i", "pipe:0",
      // The JPEG encoder refuses video in the limited range a hardware encoder makes, so the pictures are converted to the full range.
      "-vf", `fps=${STILLS_PER_SECOND},scale=${STILL_WIDTH}:-2:out_range=pc,format=yuvj420p`,
      "-q:v", "5", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
    ]);
    const decoder: Decoder = { process, pending: Buffer.alloc(0) };
    process.stdout.on("data", (chunk: Buffer) => this.readStills(deviceId, decoder, chunk));
    process.stderr.on("data", (chunk: Buffer) => log("ai.decoder", { deviceId, message: chunk.toString().slice(0, 300) }));
    process.stdin.on("error", () => undefined); // a decoder that ended is replaced at the next key picture
    process.on("error", (error) => {
      log("ai.decoder", { deviceId, message: `ffmpeg could not start: ${error.message}` });
      this.decoders.delete(deviceId);
    });
    process.on("close", () => {
      if (this.decoders.get(deviceId) === decoder) this.decoders.delete(deviceId);
    });
    this.decoders.set(deviceId, decoder);
    return decoder;
  }

  /** A JPEG goes from its first two bytes to its last two, the stream is cut there. */
  private readStills(deviceId: string, decoder: Decoder, chunk: Buffer): void {
    decoder.pending = Buffer.concat([decoder.pending, chunk]);
    for (;;) {
      const start = decoder.pending.indexOf(JPEG_START);
      const end = start < 0 ? -1 : decoder.pending.indexOf(JPEG_END, start + 2);
      if (end < 0) return;
      this.sink(deviceId, decoder.pending.subarray(start, end + 2).toString("base64"));
      decoder.pending = decoder.pending.subarray(end + 2);
    }
  }

  private stopDecoder(deviceId: string): void {
    const decoder = this.decoders.get(deviceId);
    if (!decoder) return;
    this.decoders.delete(deviceId);
    decoder.process.stdin.end();
    decoder.process.kill();
  }
}
