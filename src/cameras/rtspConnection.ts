import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ActionSpec, CommandRequest } from "@ctos/contract";
import type { DeviceConnection } from "../fleet/fleet.js";
import { log } from "../log.js";
import type { OnvifPtz } from "./onvif.js";

export const CAMERA_FPS = 10;
export const CAMERA_WIDTH = 1280;
const MAX_ZOOM = 4;
const RESTART_AFTER_MS = 3000;
/** A turn stops by itself unless the command is repeated, so a lost "stop" does not leave the camera turning. */
const TURN_STOPS_AFTER_MS = 600;
const MAX_HEAD_SPEED = 60;
const JPEG_START = Buffer.from([0xff, 0xd8]);
const JPEG_END = Buffer.from([0xff, 0xd9]);

const ZOOM: ActionSpec = {
  name: "zoom", label: "Zoom", description: "Digital zoom on the centre of the picture", mode: "direct",
  params: [{ name: "level", type: "number", required: true, description: "1 is the whole picture", min: 1, max: MAX_ZOOM }],
};
const STOP: ActionSpec = { name: "stop", label: "Stop", description: "Stop turning", mode: "direct", params: [] };
/** Same name and parameters as the neck of a robot, so the head controls of the console turn the camera. */
const RECOGNITION: ActionSpec = {
  name: "recognition_view", label: "Facial recognition", description: "Recognise the faces in the picture while somebody watches", mode: "direct",
  params: [{ name: "mode", type: "enum", required: true, description: "on or off", options: ["on", "off"] }],
};
const HEAD: ActionSpec = {
  name: "head", label: "Pan and tilt", description: "Turn the camera, send repeatedly", mode: "direct",
  params: [
    { name: "yawSpeed", type: "number", required: true, description: "Degrees a second, positive looks right", min: -MAX_HEAD_SPEED, max: MAX_HEAD_SPEED },
    { name: "pitchSpeed", type: "number", required: true, description: "Degrees a second, positive looks up", min: -MAX_HEAD_SPEED, max: MAX_HEAD_SPEED },
  ],
};

export const cameraActions = (canTurn: boolean, canRecognise = false): ActionSpec[] =>
  [...(canTurn ? [HEAD] : []), ZOOM, STOP, ...(canRecognise ? [RECOGNITION] : [])];

/** What a camera gives out: pictures while watched, and its sound while somebody listens. */
export interface CameraOutput {
  onJpeg: (data: string) => void;
  /** Given the pictures too while recognition is on. */
  onFaceFrame?: (data: string) => void;
  /** 16 bit mono PCM at 16 kHz, base64. */
  onAudio?: (data: string) => void;
}

/** 100 ms of sound, the size of the pieces a robot sends. */
const AUDIO_PIECE_BYTES = 3200;

type Spawn = (command: string, args: string[]) => ChildProcessWithoutNullStreams;

export interface RtspSource {
  deviceId: string;
  url: string;
  username?: string;
  password?: string;
}

/** The stream address with the credentials in it, which is how ffmpeg takes them. Never log the result. */
export function streamUrl({ url, username, password }: RtspSource): string {
  const address = new URL(url);
  if (username) address.username = encodeURIComponent(username);
  if (password) address.password = encodeURIComponent(password);
  return address.toString();
}

/**
 * Stands where the link of a robot would be, for a camera that cannot run the ctOS app: the fleet asks it
 * for video and sends it commands like any device. ffmpeg reads the RTSP stream only while somebody watches.
 */
export class RtspConnection implements DeviceConnection {
  private process?: ChildProcessWithoutNullStreams;
  private restart?: NodeJS.Timeout;
  private turnTimer?: NodeJS.Timeout;
  private isWanted = false;
  private zoom = 1;
  private isRecognising = false;
  private ear?: ChildProcessWithoutNullStreams;
  private earRestart?: NodeJS.Timeout;

  constructor(
    private readonly source: RtspSource,
    private readonly output: CameraOutput,
    private readonly ptz?: OnvifPtz,
    private readonly launch: Spawn = (command, args) => spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] }),
  ) {}

  get canTurn(): boolean {
    return this.ptz !== undefined;
  }

  setVideo(streaming: boolean): boolean {
    this.isWanted = streaming;
    if (!streaming) this.stopStream();
    else if (!this.process) this.startStream();
    return true;
  }

  sendCommand({ action, params }: { action: string; params: CommandRequest["params"] }): boolean {
    if (action === "zoom") this.setZoom(Number(params.level));
    if (action === "head") this.turn(Number(params.yawSpeed) / MAX_HEAD_SPEED, Number(params.pitchSpeed) / MAX_HEAD_SPEED);
    if (action === "stop") this.turn(0, 0);
    if (action === "recognition_view") this.isRecognising = params.mode === "on";
    return true;
  }

  close(): void {
    this.isWanted = false;
    clearTimeout(this.turnTimer);
    this.stopStream();
    this.setListening(false);
  }

  /** Reads the sound of the stream in a process of its own, so a camera without a microphone keeps its picture. */
  setListening(isListening: boolean): void {
    clearTimeout(this.earRestart);
    const ear = this.ear;
    this.ear = undefined;
    ear?.kill("SIGKILL");
    if (isListening) this.startEar();
  }

  private deliver(jpeg: string): void {
    this.output.onJpeg(jpeg);
    if (this.isRecognising) this.output.onFaceFrame?.(jpeg);
  }

  private startEar(): void {
    const ear = this.launch("ffmpeg", [
      "-loglevel", "error",
      "-rtsp_transport", "tcp", "-i", streamUrl(this.source),
      "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1",
    ]);
    this.ear = ear;
    let pending = Buffer.alloc(0);
    ear.stdout.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (; pending.length >= AUDIO_PIECE_BYTES; pending = pending.subarray(AUDIO_PIECE_BYTES)) {
        this.output.onAudio?.(pending.subarray(0, AUDIO_PIECE_BYTES).toString("base64"));
      }
    });
    ear.stderr.on("data", () => undefined);
    ear.stdin.on("error", () => undefined);
    const ended = () => {
      if (this.ear !== ear) return; // stopped on purpose
      log("camera.sound_failed", { deviceId: this.source.deviceId });
      this.ear = undefined;
      this.earRestart = setTimeout(() => this.startEar(), RESTART_AFTER_MS);
    };
    ear.on("error", ended);
    ear.on("close", ended);
  }

  // A camera has no screen, speaker or controller to tell.
  setController(): void {}
  setScreenImage(): boolean { return false; }
  sendSpeech(): boolean { return false; }
  setClip(): boolean { return false; }
  sendFrame(): boolean { return false; }

  private turn(pan: number, tilt: number): void {
    if (!this.ptz) return;
    clearTimeout(this.turnTimer);
    const isMoving = pan !== 0 || tilt !== 0;
    const report = (error: unknown) => log("camera.ptz_failed", { deviceId: this.source.deviceId, cause: error instanceof Error ? error.message : String(error) });
    (isMoving ? this.ptz.move(pan, tilt) : this.ptz.stop()).catch(report);
    if (isMoving) this.turnTimer = setTimeout(() => void this.ptz!.stop().catch(report), TURN_STOPS_AFTER_MS);
  }

  private setZoom(level: number): void {
    if (level === this.zoom) return;
    this.zoom = level;
    if (!this.process) return;
    this.stopStream();
    this.startStream();
  }

  private startStream(): void {
    const crop = this.zoom > 1 ? `crop=iw/${this.zoom}:ih/${this.zoom},` : "";
    const process = this.launch("ffmpeg", [
      "-loglevel", "error",
      "-rtsp_transport", "tcp", "-i", streamUrl(this.source),
      "-an", "-vf", `fps=${CAMERA_FPS},${crop}scale=${CAMERA_WIDTH}:-2:out_range=pc,format=yuvj420p`,
      "-q:v", "6", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
    ]);
    this.process = process;
    let pending = Buffer.alloc(0);
    process.stdout.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (let end = pending.indexOf(JPEG_END); end >= 0; end = pending.indexOf(JPEG_END)) {
        const start = pending.indexOf(JPEG_START);
        if (start >= 0 && start < end) this.deliver(pending.subarray(start, end + JPEG_END.length).toString("base64"));
        pending = pending.subarray(end + JPEG_END.length);
      }
    });
    // ffmpeg repeats the address in its messages, with the password, so only the fact is logged.
    process.stderr.on("data", () => undefined);
    process.stdin.on("error", () => undefined);
    process.on("error", () => this.streamEnded(process));
    process.on("close", () => this.streamEnded(process));
  }

  private streamEnded(ended: ChildProcessWithoutNullStreams): void {
    if (this.process !== ended) return; // stopped on purpose
    this.process = undefined;
    log("camera.stream_failed", { deviceId: this.source.deviceId });
    if (this.isWanted) this.restart = setTimeout(() => this.startStream(), RESTART_AFTER_MS);
  }

  private stopStream(): void {
    clearTimeout(this.restart);
    const process = this.process;
    this.process = undefined;
    process?.kill("SIGKILL");
  }
}
