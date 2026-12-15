/**
 * Simulated devices for demos and tests. Each one enrolls with its own key pair, waits for approval,
 * then connects over the encrypted device link like a real robot would.
 *
 * Env: SERVER_URL (default http://localhost:8080), SERVER_PUBLIC_KEY or SERVER_PUBLIC_KEY_FILE,
 * IDENTITY_DIR (where device keys are kept between runs, default ./data/simulator).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeviceLinkClient, fingerprint, formatFingerprint, generateIdentity, type Identity } from "@ctos/contract/link";
import type { ActionSpec } from "@ctos/contract";
import jpeg from "jpeg-js";
import { SimulatedNavigation, navigationActions } from "./campusSimulator.js";

const SERVER_URL = (process.env.SERVER_URL ?? "http://localhost:8080").replace(/\/$/, "");
const IDENTITY_DIR = process.env.IDENTITY_DIR ?? "./data/simulator";
const ENROLLMENT_POLL_MS = 3000;
const ORDER_DURATION_MS = 1500;
const TELEMETRY_INTERVAL_MS = 1000;

const buddyActions: ActionSpec[] = [
  { name: "speak", label: "Speak", description: "Say a sentence out loud", mode: "order",
    params: [{ name: "text", type: "string", required: true, description: "Sentence to say" }] },
  { name: "set_mood", label: "Set mood", description: "Change the facial expression", mode: "order",
    params: [{ name: "mood", type: "enum", required: true, description: "Target mood", options: ["happy", "sad", "surprised", "sleepy", "angry"] }] },
  { name: "move_to", label: "Move to", description: "Go to a position relative to the current one", mode: "order",
    params: [
      { name: "forwardM", type: "number", required: true, description: "Meters forward", min: -5, max: 5 },
      { name: "turnDeg", type: "number", required: false, description: "Rotation in degrees", min: -180, max: 180 },
    ] },
  { name: "drive", label: "Drive", description: "Live base control, send repeatedly", mode: "direct",
    params: [
      { name: "linear", type: "number", required: true, description: "Speed in m/s", min: -0.5, max: 0.5 },
      { name: "angular", type: "number", required: true, description: "Turn rate in rad/s", min: -1, max: 1 },
    ] },
  ...navigationActions,
];

const roverActions: ActionSpec[] = [
  { name: "drive", label: "Drive", description: "Live wheel control", mode: "direct",
    params: [
      { name: "linear", type: "number", required: true, description: "Speed in m/s", min: -2, max: 2 },
      { name: "angular", type: "number", required: true, description: "Turn rate in rad/s", min: -2, max: 2 },
    ] },
  { name: "set_light", label: "Set light", description: "Turn the front light on or off", mode: "direct",
    params: [{ name: "on", type: "boolean", required: true, description: "Light state" }] },
];

const SIMULATED = [
  { key: "buddy-sim", name: "Buddy Lobby", model: "Buddy", protocol: "buddy.v1", actions: buddyActions, battery: 82, hasCamera: true },
  { key: "rover-sim", name: "Rover Yard", model: "Generic rover", protocol: "direct", actions: roverActions, battery: 64, hasCamera: false },
];

const VIDEO = { codec: "jpeg" as const, width: 160, height: 120, maxFps: 10 };
const JPEG_QUALITY = 50;

/** A moving square on a gradient, so the stream is visibly alive. Pure JS encoder, no native dependency. */
function renderFrame(tick: number): Buffer {
  const { width, height } = VIDEO;
  const pixels = Buffer.alloc(width * height * 4);
  const squareX = (tick * 4) % (width - 24);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inSquare = x >= squareX && x < squareX + 24 && y >= 48 && y < 72;
      const offset = (y * width + x) * 4;
      pixels[offset] = inSquare ? 127 : 30 + (x * 40) / width;
      pixels[offset + 1] = inSquare ? 155 : 30 + (y * 40) / height;
      pixels[offset + 2] = inSquare ? 255 : 60;
      pixels[offset + 3] = 255;
    }
  }
  return jpeg.encode({ data: pixels, width, height }, JPEG_QUALITY).data;
}

function serverPublicKey(): string {
  if (process.env.SERVER_PUBLIC_KEY) return process.env.SERVER_PUBLIC_KEY.trim();
  const file = process.env.SERVER_PUBLIC_KEY_FILE;
  if (file) return readFileSync(file, "utf8").trim();
  throw new Error("Set SERVER_PUBLIC_KEY or SERVER_PUBLIC_KEY_FILE so the simulator can pin the server key");
}

interface StoredDevice extends Identity {
  deviceId?: string;
}

function loadDevice(key: string): { stored: StoredDevice; save: () => void } {
  mkdirSync(IDENTITY_DIR, { recursive: true });
  const file = join(IDENTITY_DIR, `${key}.json`);
  const stored: StoredDevice = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : generateIdentity();
  const save = () => writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
  save();
  return { stored, save };
}

async function enroll(stored: StoredDevice, save: () => void, model: string, name: string): Promise<string> {
  if (!stored.deviceId) {
    const response = await fetch(`${SERVER_URL}/api/v1/enroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: stored.publicKey, model, name }),
    });
    if (!response.ok) throw new Error(`Enrollment refused: ${response.status} ${await response.text()}`);
    stored.deviceId = ((await response.json()) as { deviceId: string }).deviceId;
    save();
  }
  console.log(`[${name}] enrollment id ${stored.deviceId}, fingerprint ${formatFingerprint(fingerprint(stored.publicKey))}`);

  for (;;) {
    const status = ((await (await fetch(`${SERVER_URL}/api/v1/enroll/${stored.deviceId}`)).json()) as { status: string }).status;
    if (status === "active") return stored.deviceId;
    if (status !== "pending") throw new Error(`Enrollment ended with status "${status}"`);
    console.log(`[${name}] waiting for an admin to approve`);
    await new Promise((resolve) => setTimeout(resolve, ENROLLMENT_POLL_MS));
  }
}

async function run(device: (typeof SIMULATED)[number], serverKey: string): Promise<void> {
  const { stored, save } = loadDevice(device.key);
  const deviceId = await enroll(stored, save, device.model, device.name);

  let battery = device.battery;
  let videoTimer: NodeJS.Timeout | undefined;
  let tick = 0;
  const navigation = device.protocol === "buddy.v1" ? new SimulatedNavigation() : undefined;
  const client: DeviceLinkClient = new DeviceLinkClient({
    url: `${SERVER_URL.replace(/^http/, "ws")}/api/ws/device`,
    deviceId,
    devicePrivateKey: stored.privateKey,
    serverPublicKey: serverKey,
    report: { protocol: device.protocol, model: device.model, actions: device.actions, ...(device.hasCamera ? { video: VIDEO } : {}) },
    onVideo: ({ streaming, fps }) => {
      clearInterval(videoTimer);
      console.log(`[${device.name}] camera ${streaming ? `on at ${fps} fps` : "off"}`);
      if (streaming) videoTimer = setInterval(() => client.sendVideoFrame(renderFrame(tick++)), 1000 / fps);
    },
    onStateChange: (state, detail) => console.log(`[${device.name}] ${state}${detail ? ` (${detail})` : ""}`),
    onCommand: async (command) => {
      if (navigation && ["follow_route", "set_pose", "set_dock_pose", "stop"].includes(command.action)) {
        const failure = navigation.handle(command.action, command.params);
        if (command.direct) return;
        return failure ? { status: "failed", message: failure } : { status: "succeeded" };
      }
      if (command.direct) return;
      await new Promise((resolve) => setTimeout(resolve, ORDER_DURATION_MS));
      console.log(`[${device.name}] did ${command.action}`);
      return { status: "succeeded" };
    },
  });
  client.start();
  setInterval(() => {
    if (Math.random() < 0.05) battery = Math.max(1, battery - 1);
    client.sendTelemetry(battery, { temperatureC: Number((35 + Math.random() * 8).toFixed(1)), signalDbm: -40 - Math.floor(Math.random() * 25), ...navigation?.readings() });
  }, TELEMETRY_INTERVAL_MS);
}

const key = serverPublicKey();
await Promise.all(SIMULATED.map((device) => run(device, key)));
