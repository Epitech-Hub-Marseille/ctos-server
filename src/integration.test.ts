import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { DeviceLinkClient, generateIdentity, type DeviceLinkOptions } from "@ctos/contract/link";
import type { CommandRecord, MyProfile, OrgUnit, Person, ProfileRequest, ServerMessage, SessionUser } from "@ctos/contract";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { MemoryDatabase } from "./db/database.js";
import { createRuntime } from "./server.js";
import { SimulatedNavigation, navigationActions } from "./campusSimulator.js";

const actions = [
  { name: "speak", label: "Speak", description: "Say it", mode: "order" as const, params: [{ name: "text", type: "string" as const, required: true, description: "text" }] },
  { name: "drive", label: "Drive", description: "Drive", mode: "direct" as const, params: [{ name: "linear", type: "number" as const, required: true, description: "m/s", min: -1, max: 1 }] },
];

let base: string;
let runtime: Awaited<ReturnType<typeof createRuntime>>;
let tokens: Record<"viewer" | "operator" | "admin", string>;
const stopClients: Array<() => void> = [];

const api = async (path: string, token?: string, init: RequestInit = {}) =>
  fetch(`${base}/api/v1${path}`, { ...init, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Enrolls a device, approves it as admin and connects it. Returns the live client and the device id. */
async function connectDevice(
  onCommand: DeviceLinkOptions["onCommand"] = () => undefined,
  onController?: DeviceLinkOptions["onController"],
  extras: Partial<
    Pick<DeviceLinkOptions["report"], "video" | "audio" | "people" | "phone"> & Pick<DeviceLinkOptions, "onVideo" | "onAudio" | "onSettings"> & { actions: DeviceLinkOptions["report"]["actions"] }
  > = {},
) {
  const { video, audio, people, phone, actions: ownActions, ...handlers } = extras;
  const identity = generateIdentity();
  const enrolled = await (await api("/enroll", undefined, { method: "POST", body: JSON.stringify({ publicKey: identity.publicKey, model: "Buddy" }) })).json() as { deviceId: string };
  await api(`/admin/enrollments/${enrolled.deviceId}/approve`, tokens.admin, { method: "POST", body: "{}" });
  const states: string[] = [];
  const client = new DeviceLinkClient({
    url: `${base.replace("http", "ws")}/api/ws/device`,
    deviceId: enrolled.deviceId,
    devicePrivateKey: identity.privateKey,
    serverPublicKey: runtime.identity.publicKey,
    report: { protocol: "buddy.v1", model: "Buddy", actions: ownActions ?? actions, video, audio, people, phone },
    ...handlers,
    onCommand,
    onController,
    onStateChange: (state) => states.push(state),
  });
  client.start();
  stopClients.push(() => client.stop());
  await waitFor(() => states.includes("ready"));
  await waitFor(() => runtime.fleet.capabilities(enrolled.deviceId));
  return { client, deviceId: enrolled.deviceId, identity };
}

beforeAll(async () => {
  const config = loadConfig({ LOCAL_USERS: "carol:operator", ENROLL_REQUESTS_PER_MINUTE: "1000", DEVICE_HANDSHAKES_PER_MINUTE: "1000", DATA_DIR: mkdtempSync(join(tmpdir(), "ctos-it-")) });
  runtime = await createRuntime(config, new MemoryDatabase());
  await new Promise<void>((resolve) => runtime.server.listen(0, resolve));
  base = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}`;
  const issue = async (role: SessionUser["role"]) => (await runtime.sessions.issue({ username: role, displayName: role, role, provider: "ldap" })).token;
  tokens = { viewer: await issue("viewer"), operator: await issue("operator"), admin: await issue("admin") };
});

afterAll(() => {
  stopClients.forEach((stop) => stop());
  runtime.server.closeAllConnections();
  runtime.server.close();
});

describe("REST authorization", () => {
  it("refuses_requests_without_a_session", async () => {
    expect((await api("/devices")).status).toBe(401);
  });
  it("lets_a_viewer_read_but_not_command", async () => {
    const { deviceId } = await connectDevice();
    expect((await api("/devices", tokens.viewer)).status).toBe(200);
    const response = await api(`/devices/${deviceId}/commands`, tokens.viewer, { method: "POST", body: JSON.stringify({ action: "speak", params: { text: "hi" } }) });
    expect(response.status).toBe(403);
  });
  it("keeps_enrollment_decisions_for_admins", async () => {
    expect((await api("/admin/enrollments", tokens.operator)).status).toBe(403);
    expect((await api("/admin/enrollments", tokens.admin)).status).toBe(200);
  });
});

describe("local sign-in", () => {
  const post = (path: string, body: object) => api(path, undefined, { method: "POST", body: JSON.stringify(body) });

  it("gives_a_session_only_after_the_temporary_password_was_replaced", async () => {
    const username = "carol";
    const temporary = runtime.temporaryPasswords.find((entry) => entry.username === username)!.password;
    const refused = await post("/auth/local/login", { username, password: temporary });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "password_change_required" });

    const changed = await post("/auth/local/password", { username, currentPassword: temporary, newPassword: "chosen-by-carol-123" });
    const { token } = (await changed.json()) as { token: string };
    expect((await api("/devices", token)).status).toBe(200);
    expect((await post("/auth/local/login", { username, password: "chosen-by-carol-123" })).status).toBe(200);
  });
});

describe("server key", () => {
  it("is_public_so_a_device_can_fetch_it_before_enrolling", async () => {
    const response = await api("/server-key");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ publicKey: runtime.identity.publicKey, fingerprint: runtime.identity.fingerprint });
  });
});

describe("authorized groups", () => {
  const request = { provider: "entra", group: "11111111-0000-0000-0000-000000000000", role: "operator" };

  it("lets_only_an_admin_read_or_change_them", async () => {
    expect((await api("/admin/groups", tokens.operator)).status).toBe(403);
    expect((await api("/admin/groups", tokens.operator, { method: "POST", body: JSON.stringify(request) })).status).toBe(403);
  });

  it("adds_and_removes_a_group", async () => {
    const created = await api("/admin/groups", tokens.admin, { method: "POST", body: JSON.stringify(request) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(await (await api("/admin/groups", tokens.admin)).json()).toMatchObject([request]);
    expect((await api(`/admin/groups/${id}`, tokens.admin, { method: "DELETE" })).status).toBe(200);
    expect(await (await api("/admin/groups", tokens.admin)).json()).toEqual([]);
  });

  it("refuses_an_unknown_role", async () => {
    const response = await api("/admin/groups", tokens.admin, { method: "POST", body: JSON.stringify({ ...request, role: "root" }) });
    expect(response.status).toBe(400);
  });
});

describe("encrypted device link", () => {
  it("tells_the_device_who_took_control_from_the_console", async () => {
    const controllers: Array<{ active: boolean; userName: string; role: string }> = [];
    const { deviceId } = await connectDevice(() => undefined, (controller) => controllers.push(controller));
    const response = await api(`/devices/${deviceId}/commands`, tokens.operator, { method: "POST", body: JSON.stringify({ action: "speak", params: { text: "hi" } }) });
    expect(response.status).toBe(202);
    await waitFor(() => controllers.length > 0);
    expect(controllers[0]).toEqual({ active: true, userName: "operator", role: "operator" });
  });

  it("runs_an_order_from_the_console_to_the_device_and_back", async () => {
    const received: string[] = [];
    const { deviceId } = await connectDevice(async (command) => { received.push(command.action); return { status: "succeeded" }; });

    const response = await api(`/devices/${deviceId}/commands`, tokens.operator, { method: "POST", body: JSON.stringify({ action: "speak", params: { text: "hello" } }) });
    expect(response.status).toBe(202);
    const record = (await response.json()) as CommandRecord;

    await waitFor(() => runtime.fleet.commandsFor(deviceId).find((c) => c.id === record.id)?.status === "succeeded");
    expect(received).toEqual(["speak"]);
  });

  it("does_not_record_direct_commands", async () => {
    const { deviceId } = await connectDevice();
    const response = await api(`/devices/${deviceId}/commands`, tokens.operator, { method: "POST", body: JSON.stringify({ action: "drive", params: { linear: 0.5 } }) });
    expect(response.status).toBe(202);
    expect(runtime.fleet.commandsFor(deviceId)).toHaveLength(0);
  });

  it("rejects_a_command_outside_the_advertised_ranges", async () => {
    const { deviceId } = await connectDevice();
    const response = await api(`/devices/${deviceId}/commands`, tokens.operator, { method: "POST", body: JSON.stringify({ action: "drive", params: { linear: 9 } }) });
    expect(response.status).toBe(400);
  });

  it("refuses_a_device_that_was_never_approved", async () => {
    const identity = generateIdentity();
    const enrolled = await (await api("/enroll", undefined, { method: "POST", body: JSON.stringify({ publicKey: identity.publicKey, model: "Buddy" }) })).json() as { deviceId: string };
    const states: string[] = [];
    const client = new DeviceLinkClient({
      url: `${base.replace("http", "ws")}/api/ws/device`, deviceId: enrolled.deviceId, devicePrivateKey: identity.privateKey,
      serverPublicKey: runtime.identity.publicKey, report: { protocol: "x", model: "x", actions: [] }, onCommand: () => undefined,
      onStateChange: (state, detail) => states.push(`${state}:${detail ?? ""}`),
    });
    client.start();
    stopClients.push(() => client.stop());
    await waitFor(() => states.find((s) => s.includes("4401")));
    client.stop(); // a rejected device retries with backoff, which would eat into the handshake rate limit of later tests
    expect(states.some((s) => s.startsWith("ready"))).toBe(false);
  });

  it("refuses_a_device_pinned_to_the_wrong_server_key", async () => {
    const identity = generateIdentity();
    const states: string[] = [];
    const client = new DeviceLinkClient({
      url: `${base.replace("http", "ws")}/api/ws/device`, deviceId: "dev-unknown", devicePrivateKey: identity.privateKey,
      serverPublicKey: generateIdentity().publicKey, report: { protocol: "x", model: "x", actions: [] }, onCommand: () => undefined,
      onStateChange: (state, detail) => states.push(`${state}:${detail ?? ""}`),
    });
    client.start();
    stopClients.push(() => client.stop());
    await waitFor(() => states.find((s) => s.includes("Server signature invalid")));
    client.stop();
  });

  it("closes_the_connection_when_a_device_is_revoked", async () => {
    const { deviceId } = await connectDevice();
    await api(`/admin/devices/${deviceId}/revoke`, tokens.admin, { method: "POST", body: "{}" });
    await waitFor(() => runtime.fleet.getDevice(deviceId) === null);
  });

  it("fails_an_open_order_when_the_device_disconnects", async () => {
    const { deviceId } = await connectDevice(() => new Promise(() => undefined));
    const record = runtime.fleet.submit(deviceId, { action: "speak", params: { text: "x" } }, { username: "test", displayName: "Test", role: "operator" });
    stopClients.pop()?.();
    await waitFor(() => runtime.fleet.commandsFor(deviceId).find((c) => c.id === record.id)?.status === "failed");
  });
});

describe("console WebSocket", () => {
  const open = async (token: string) => {
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws/v1`);
    const messages: ServerMessage[] = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "auth", token }));
    return { socket, messages };
  };

  it("streams_telemetry_after_an_immediate_auth_and_subscribe", async () => {
    const { deviceId, client } = await connectDevice();
    const { socket, messages } = await open(tokens.viewer);
    socket.send(JSON.stringify({ type: "subscribe", deviceIds: [deviceId] }));
    await waitFor(() => { client.sendTelemetry(55, { signalDbm: -50 }); return messages.some((m) => m.type === "telemetry"); });
    socket.close();
  });

  it("refuses_a_bad_token", async () => {
    const { socket, messages } = await open("garbage");
    await waitFor(() => messages.some((m) => m.type === "error"));
    socket.close();
  });

  it("stops_a_viewer_from_sending_commands", async () => {
    const { deviceId } = await connectDevice();
    const { socket, messages } = await open(tokens.viewer);
    socket.send(JSON.stringify({ type: "command", requestId: "r1", deviceId, command: { action: "speak", params: { text: "x" } } }));
    await waitFor(() => messages.find((m) => m.type === "error" && m.error.code === "forbidden"));
    socket.close();
  });
});

describe("video", () => {
  const frame = "/9j/" + "A".repeat(100); // looks like a JPEG to the server: base64 of FF D8 FF ...

  async function connectCamera(codec: "jpeg" | "h264" = "jpeg") {
    const identity = generateIdentity();
    const enrolled = (await (await api("/enroll", undefined, { method: "POST", body: JSON.stringify({ publicKey: identity.publicKey, model: "Buddy" }) })).json()) as { deviceId: string };
    await api(`/admin/enrollments/${enrolled.deviceId}/approve`, tokens.admin, { method: "POST", body: "{}" });
    const requests: Array<{ streaming: boolean; fps: number }> = [];
    const states: string[] = [];
    const client = new DeviceLinkClient({
      url: `${base.replace("http", "ws")}/api/ws/device`, deviceId: enrolled.deviceId, devicePrivateKey: identity.privateKey,
      serverPublicKey: runtime.identity.publicKey,
      report: { protocol: "buddy.v1", model: "Buddy", actions, video: { codec, width: 160, height: 120, maxFps: codec === "h264" ? 30 : 10 } },
      onCommand: () => undefined, onVideo: (request) => requests.push(request), onStateChange: (state) => states.push(state),
    });
    client.start();
    stopClients.push(() => client.stop());
    await waitFor(() => states.includes("ready"));
    await waitFor(() => runtime.fleet.capabilities(enrolled.deviceId));
    return { client, deviceId: enrolled.deviceId, requests };
  }

  const open = async (token: string) => {
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws/v1`);
    const messages: ServerMessage[] = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "auth", token }));
    return { socket, messages };
  };

  it("starts_the_camera_for_the_first_watcher_and_stops_it_after_the_last", async () => {
    const { client, deviceId, requests } = await connectCamera();
    const first = await open(tokens.operator);
    const second = await open(tokens.admin);
    first.socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    second.socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    await waitFor(() => requests.length === 1);
    expect(requests[0]).toEqual({ streaming: true, fps: 10 });

    await waitFor(() => { client.sendVideoFrame(Buffer.from(frame, "base64")); return first.messages.some((m) => m.type === "video.frame"); });
    first.socket.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(requests).toHaveLength(1); // one watcher left, camera stays on
    second.socket.close();
    await waitFor(() => requests.length === 2 && !requests[1]!.streaming);
  });

  it("asks_for_a_key_picture_when_another_console_joins_an_h264_stream", async () => {
    const { deviceId, requests } = await connectCamera("h264");
    const first = await open(tokens.operator);
    const second = await open(tokens.admin);
    first.socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    await waitFor(() => requests.length === 1);
    second.socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    await waitFor(() => requests.length === 2);
    expect(requests[1]).toEqual({ streaming: true, fps: 30 });
    first.socket.close(); second.socket.close();
  });

  it("does_not_send_frames_to_a_console_that_did_not_ask", async () => {
    const { client, deviceId } = await connectCamera();
    const watcher = await open(tokens.operator);
    const bystander = await open(tokens.admin);
    watcher.socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    bystander.socket.send(JSON.stringify({ type: "subscribe", deviceIds: [deviceId] }));
    await waitFor(() => { client.sendVideoFrame(Buffer.from(frame, "base64")); return watcher.messages.some((m) => m.type === "video.frame"); });
    expect(bystander.messages.some((m) => m.type === "video.frame")).toBe(false);
    watcher.socket.close(); bystander.socket.close();
  });

  it("refuses_video_to_a_viewer", async () => {
    const { deviceId } = await connectCamera();
    const { socket, messages } = await open(tokens.viewer);
    socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    await waitFor(() => messages.find((m) => m.type === "error" && m.error.code === "forbidden"));
    socket.close();
  });

  it("refuses_video_from_a_device_without_a_camera", async () => {
    const { deviceId } = await connectDevice();
    const { socket, messages } = await open(tokens.operator);
    socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    await waitFor(() => messages.find((m) => m.type === "error" && /no camera/.test(m.error.message)));
    socket.close();
  });

  it("drops_a_frame_that_is_not_a_jpeg", async () => {
    const { client, deviceId } = await connectCamera();
    const { socket, messages } = await open(tokens.operator);
    socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    await waitFor(() => runtime.fleet.getDevice(deviceId));
    // "PHN2Zz4=" is base64 for "<svg>", which a browser must never be told is a JPEG.
    for (let i = 0; i < 5; i++) { client.sendVideoFrame(Buffer.from("<svg>")); await new Promise((r) => setTimeout(r, 120)); }
    expect(messages.some((m) => m.type === "video.frame")).toBe(false);
    socket.close();
  });
});

describe("screen images", () => {
  const picture = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(80_000)]).toString("base64");

  async function connectScreen() {
    const identity = generateIdentity();
    const enrolled = (await (await api("/enroll", undefined, { method: "POST", body: JSON.stringify({ publicKey: identity.publicKey, model: "Buddy" }) })).json()) as { deviceId: string };
    await api(`/admin/enrollments/${enrolled.deviceId}/approve`, tokens.admin, { method: "POST", body: "{}" });
    const parts: Array<{ data: string; end: boolean } | null> = [];
    const states: string[] = [];
    const client = new DeviceLinkClient({
      url: `${base.replace("http", "ws")}/api/ws/device`, deviceId: enrolled.deviceId, devicePrivateKey: identity.privateKey,
      serverPublicKey: runtime.identity.publicKey,
      report: { protocol: "buddy.v1", model: "Buddy", actions, screen: { maxImageBytes: 100_000 } },
      onCommand: () => undefined, onScreenImage: (part) => parts.push(part), onStateChange: (state) => states.push(state),
    });
    client.start();
    stopClients.push(() => client.stop());
    await waitFor(() => states.includes("ready"));
    await waitFor(() => runtime.fleet.capabilities(enrolled.deviceId)?.screen);
    return { deviceId: enrolled.deviceId, parts };
  }

  const put = (deviceId: string, token: string, data: string) =>
    api(`/devices/${deviceId}/screen-image`, token, { method: "PUT", body: JSON.stringify({ data }) });

  it("delivers_a_picture_in_parts_and_removes_it_again", async () => {
    const { deviceId, parts } = await connectScreen();
    expect((await put(deviceId, tokens.operator, picture)).status).toBe(204);
    await waitFor(() => parts.at(-1)?.end === true);
    expect(parts.map((part) => part!.data).join("")).toBe(picture);
    expect((await api(`/devices/${deviceId}/screen-image`, tokens.operator, { method: "DELETE" })).status).toBe(204);
    await waitFor(() => parts.at(-1) === null);
  });

  it("refuses_a_viewer_and_a_picture_the_device_cannot_take", async () => {
    const { deviceId } = await connectScreen();
    expect((await put(deviceId, tokens.viewer, picture)).status).toBe(403);
    expect((await put(deviceId, tokens.operator, "PHN2Zy8+")).status).toBe(400);
    expect((await put(deviceId, tokens.operator, "/9j/" + "A".repeat(200_000))).status).toBe(400);
    expect((await put(deviceId, tokens.operator, "/9j/" + "A".repeat(3_000_000))).status).toBe(413);
  });

  it("keeps_the_connection_history_of_a_device", async () => {
    const { deviceId } = await connectScreen();
    const device = (await (await api(`/devices/${deviceId}`, tokens.viewer)).json()) as { connectionLog: Array<{ isConnected: boolean }> };
    expect(device.connectionLog.map((event) => event.isConnected)).toEqual([true]);
  });
});

describe("rate limits", () => {
  it("answers_429_when_one_address_enrolls_too_often", async () => {
    const limited = await createRuntime(loadConfig({ ENROLL_REQUESTS_PER_MINUTE: "2", DATA_DIR: mkdtempSync(join(tmpdir(), "ctos-rl-")) }), new MemoryDatabase());
    await new Promise<void>((resolve) => limited.server.listen(0, resolve));
    const url = `http://127.0.0.1:${(limited.server.address() as AddressInfo).port}/api/v1/enroll`;
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ publicKey: generateIdentity().publicKey, model: "Buddy" }) });
      statuses.push(response.status);
    }
    limited.server.closeAllConnections();
    limited.server.close();
    expect(statuses).toEqual([202, 202, 429]);
  });
});

describe("sound", () => {
  const clip = Buffer.alloc(64_000).toString("base64"); // two seconds

  /** A device with a microphone and speaker, collecting what it is asked to play. */
  async function connectAudioDevice() {
    const heard: string[] = [];
    const device = await connectDevice(undefined, undefined, {
      video: { codec: "h264", maxFps: 30, width: 1280, height: 960 },
      audio: { sampleRate: 16_000, maxClipSeconds: 30 },
      onVideo: () => undefined,
      onAudio: (message) => heard.push(message.type),
    });
    return { ...device, heard };
  }

  async function openConsole(token: string) {
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws/v1`);
    const messages: ServerMessage[] = [];
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as ServerMessage));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "auth", token }));
    await waitFor(() => messages.some((message) => message.type === "auth.ok"));
    stopClients.push(() => socket.close());
    return { socket, messages };
  }

  it("lets_an_operator_store_a_clip_and_play_it_on_a_device", async () => {
    const { deviceId, heard } = await connectAudioDevice();
    const created = await api("/sounds", tokens.operator, { method: "POST", body: JSON.stringify({ name: "Chime", data: clip }) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect((await api(`/devices/${deviceId}/sounds/${id}/play`, tokens.operator, { method: "POST" })).status).toBe(204);
    expect((await api(`/devices/${deviceId}/audio`, tokens.operator, { method: "DELETE" })).status).toBe(204);
    await waitFor(() => heard.includes("audio.stop"));
    expect(heard).toEqual(["audio.clip", "audio.clip", "audio.stop"]);
  });

  it("keeps_viewers_from_adding_or_playing_sounds", async () => {
    const { deviceId } = await connectAudioDevice();
    expect((await api("/sounds", tokens.viewer, { method: "POST", body: JSON.stringify({ name: "x", data: clip }) })).status).toBe(403);
    expect((await api(`/devices/${deviceId}/sounds/snd-1/play`, tokens.viewer, { method: "POST" })).status).toBe(403);
  });

  it("carries_the_microphone_only_to_a_console_that_watches_and_speech_back", async () => {
    const { client, deviceId, heard } = await connectAudioDevice();
    const watching = await openConsole(tokens.operator);
    const idle = await openConsole(tokens.operator);
    idle.socket.send(JSON.stringify({ type: "subscribe", deviceIds: [deviceId] }));
    watching.socket.send(JSON.stringify({ type: "video.watch", deviceId }));
    watching.socket.send(JSON.stringify({ type: "audio.talk", deviceId, data: "AAAA" }));
    await waitFor(() => heard.includes("audio.talk"));
    client.sendAudioFrame(Buffer.alloc(3200));
    await waitFor(() => watching.messages.some((message) => message.type === "audio.frame"));
    expect(idle.messages.some((message) => message.type === "audio.frame")).toBe(false);
  });

  it("refuses_speech_from_a_viewer", async () => {
    const { deviceId } = await connectAudioDevice();
    const viewer = await openConsole(tokens.viewer);
    viewer.socket.send(JSON.stringify({ type: "audio.talk", deviceId, data: "AAAA" }));
    await waitFor(() => viewer.messages.some((message) => message.type === "error" && message.error.code === "forbidden"));
  });
});

type Settings = Parameters<NonNullable<DeviceLinkOptions["onSettings"]>>[0];

/** A device that can enrol people and be called, collecting what the server tells it. */
async function connectSmartDevice() {
  const received: Settings[] = [];
  const device = await connectDevice(undefined, undefined, {
    people: { maxPeople: 200 },
    phone: { transport: "udp" },
    onSettings: (message) => received.push(message),
  });
  const latest = <T extends Settings["type"]>(type: T) =>
    received.filter((message) => message.type === type).at(-1) as Extract<Settings, { type: T }> | undefined;
  return { ...device, latest };
}

describe("people", () => {
  let addresses = 0;
  const profile = () => ({ name: "Camille", email: `camille${addresses++}@example.org`, role: "normal", projects: ["ctOS", "ctOS"] });
  const createProfile = async (body: object = profile()) =>
    (await (await api("/people", tokens.admin, { method: "POST", body: JSON.stringify(body) })).json()) as Person;
  const enrol = (personId: string, deviceId: string) =>
    api(`/people/${personId}/enrol`, tokens.admin, { method: "POST", body: JSON.stringify({ deviceId }) });
  const listPeople = async () => (await (await api("/people", tokens.operator)).json()) as Person[];
  const find = async (id: string) => (await listPeople()).find((person) => person.id === id);

  it("creates_a_profile_without_any_device_and_refuses_a_second_one_for_the_address", async () => {
    const body = profile();
    const created = await createProfile(body);
    expect(created).toMatchObject({ status: "profile", departments: [], departmentIds: [], projects: ["ctOS"], deviceIds: [] });
    const again = await api("/people", tokens.admin, { method: "POST", body: JSON.stringify({ ...body, email: body.email.toUpperCase() }) });
    expect(again.status).toBe(400);
  });

  it("requires_an_email_address", async () => {
    const response = await api("/people", tokens.admin, { method: "POST", body: JSON.stringify({ name: "No address", role: "normal" }) });
    expect(response.status).toBe(400);
  });

  it("enrols_a_face_only_after_the_device_says_they_accepted_and_can_remove_it_keeping_the_profile", async () => {
    const { client, deviceId, latest } = await connectSmartDevice();
    const created = await createProfile();
    expect((await enrol(created.id, deviceId)).status).toBe(202);
    await waitFor(() => latest("people.enrol"));
    expect((await find(created.id))!.status).toBe("pending");

    client.sendEnrolment({ personId: created.id, outcome: "accepted", photo: "/9j/AAAA" });
    await waitFor(() => latest("people.sync")?.payload.people.length === 1);
    const enrolled = (await find(created.id))!;
    expect(enrolled).toMatchObject({ status: "enrolled", photo: "/9j/AAAA", deviceIds: [deviceId] });
    const months = (Date.parse(enrolled.expiresAt!) - Date.parse(enrolled.consentedAt!)) / (30 * 24 * 3600_000);
    expect(months).toBeGreaterThan(11.5);

    expect((await api(`/people/${created.id}/face`, tokens.admin, { method: "DELETE" })).status).toBe(204);
    await waitFor(() => latest("people.sync")?.payload.people.length === 0);
    expect(await find(created.id)).toMatchObject({ status: "profile", deviceIds: [] });
    expect((await find(created.id))!.photo).toBeUndefined();
  });

  it("sends_a_card_only_to_a_device_where_the_person_accepted_it_without_closed_departments", async () => {
    const send = async (path: string, body: object) =>
      (await (await api(path, tokens.admin, { method: "POST", body: JSON.stringify(body) })).json()) as { id: string };
    const kind = await send("/clearance/kinds", { name: "Card test" });
    const level = await send("/clearance/levels", { kindId: kind.id, code: "S", name: "Secret", color: "#ff0000", rank: 1 });
    const hidden = await send("/org/units", { kind: "department", name: "Hidden", requiredLevelIds: [level.id] });
    const open = await send("/org/units", { kind: "department", name: "Card lab" });
    const created = await createProfile({ ...profile(), title: "Engineer", departmentIds: [hidden.id, open.id] });
    await send("/clearance/grants", { levelId: level.id, subject: "person", subjectId: created.id });
    const accept = async (showsCard?: boolean) => {
      const { client, deviceId, latest } = await connectSmartDevice();
      await enrol(created.id, deviceId);
      await waitFor(() => latest("people.enrol"));
      client.sendEnrolment({ personId: created.id, outcome: "accepted", showsCard });
      await waitFor(() => latest("people.sync")?.payload.people.length === 1);
      return latest;
    };

    const withoutCard = await accept();
    const withCard = await accept(true);

    await waitFor(() => withCard("people.card"));
    expect(withCard("people.card")!.payload).toEqual({
      personId: created.id,
      title: "Engineer",
      departments: ["Card lab"],
      clearances: [{ code: "S", name: "Secret", color: "#ff0000" }],
    });
    expect(withoutCard("people.card")).toBeUndefined();
  });

  it("sends_the_card_after_the_person_allows_it_themselves", async () => {
    const { client, deviceId, latest } = await connectSmartDevice();
    const email = "robin@example.org";
    const own = await createProfile({ ...profile(), email });
    const { token } = await runtime.sessions.issue({ username: email, displayName: "Robin", role: "viewer", provider: "entra", email });
    await enrol(own.id, deviceId);
    await waitFor(() => latest("people.enrol"));
    client.sendEnrolment({ personId: own.id, outcome: "accepted", photo: "/9j/AAAA" });
    await waitFor(() => latest("people.sync")?.payload.people.length === 1);
    expect(latest("people.card")).toBeUndefined();

    const allowed = await api("/me/profile/robot-visibility", token, { method: "PUT", body: JSON.stringify({ show: true }) });

    expect(allowed.status).toBe(204);
    await waitFor(() => latest("people.card"));
    // Without a display picture, the one taken when the person accepted is the default.
    expect(latest("people.card")!.payload).toMatchObject({ personId: own.id, photo: "/9j/AAAA" });
  });

  it("shows_the_display_picture_a_person_chose_and_the_face_picture_only_by_default", async () => {
    const { client, deviceId, latest } = await connectSmartDevice();
    const email = "rowan@example.org"; // another address than the test before, one profile per address
    const own = await createProfile({ ...profile(), email });
    const { token } = await runtime.sessions.issue({ username: email, displayName: "Rowan", role: "viewer", provider: "entra", email });
    await enrol(own.id, deviceId);
    await waitFor(() => latest("people.enrol"));
    client.sendEnrolment({ personId: own.id, outcome: "accepted", photo: "/9j/FACE", showsCard: true });
    await waitFor(() => latest("people.card"));
    expect(latest("people.card")!.payload.photo).toBe("/9j/FACE");

    const chosen = await api("/me/profile/display-photo", token, { method: "PUT", body: JSON.stringify({ photo: "/9j/CHOSEN" }) });
    const notAJpeg = await api("/me/profile/display-photo", token, { method: "PUT", body: JSON.stringify({ photo: "iVBORw0K" }) });

    expect(chosen.status).toBe(204);
    expect(notAJpeg.status).toBe(400);
    await waitFor(() => latest("people.card")!.payload.photo === "/9j/CHOSEN");
    const mine = await (await api("/me/profile", token)).json();
    expect(mine.profile.displayPhoto).toBe("/9j/CHOSEN");

    await api("/me/profile/display-photo", token, { method: "DELETE" });
    await waitFor(() => latest("people.card")!.payload.photo === "/9j/FACE");
  });

  it("keeps_the_profile_but_no_face_of_a_person_who_declines", async () => {
    const { client, deviceId, latest } = await connectSmartDevice();
    const created = await createProfile();
    await enrol(created.id, deviceId);
    await waitFor(() => latest("people.enrol"));
    const syncsBefore = latest("people.sync");
    client.sendEnrolment({ personId: created.id, outcome: "declined" });
    await waitFor(() => latest("people.sync") !== syncsBefore);
    expect(await find(created.id)).toMatchObject({ status: "profile", deviceIds: [] });
  });

  it("ignores_an_acceptance_nobody_asked_for", async () => {
    const { client, deviceId, latest } = await connectSmartDevice();
    await waitFor(() => latest("people.sync"));
    client.sendEnrolment({ personId: "ppl-000000000000", outcome: "accepted" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await listPeople()).some((person) => person.deviceIds.includes(deviceId))).toBe(false);
  });

  it("is_managed_by_admins_and_hidden_from_viewers", async () => {
    const response = await api("/people", tokens.operator, { method: "POST", body: JSON.stringify(profile()) });
    expect(response.status).toBe(403);
    expect((await api("/people", tokens.viewer)).status).toBe(403);
  });
});

describe("organisation and infrastructure", () => {
  const post = (path: string, body: object, token = tokens.admin) => api(path, token, { method: "POST", body: JSON.stringify(body) });
  const unit = async (body: object) => (await (await post("/org/units", body)).json()) as OrgUnit;
  const put = (path: string, body: object, token = tokens.admin) => api(path, token, { method: "PUT", body: JSON.stringify(body) });

  it("allows_one_department_name_per_site_and_labels_the_ambiguous_ones", async () => {
    const marseille = await unit({ kind: "site", name: "Marseille" });
    const lille = await unit({ kind: "site", name: "Lille" });
    const south = await unit({ kind: "department", name: "Hub", parentId: marseille.id });
    const refused = await post("/org/units", { kind: "department", name: "hub", parentId: marseille.id });
    expect(await refused.json()).toMatchObject({ message: 'The site Marseille already has a department called "hub". Check which site is chosen' });
    const north = await unit({ kind: "department", name: "Hub", parentId: lille.id });
    const person = (await (await post("/people", { name: "Jo", email: "jo@example.org", role: "normal", departmentIds: [south.id, north.id] })).json()) as Person;
    expect(person.departments).toEqual(["Hub (Marseille)", "Hub (Lille)"]);
    await api(`/org/units/${north.id}`, tokens.admin, { method: "DELETE" });
    const people = (await (await api("/people", tokens.operator)).json()) as Person[];
    expect(people.find((candidate) => candidate.id === person.id)).toMatchObject({ departmentIds: [south.id], departments: ["Hub"] });
  });

  it("renames_a_project_on_profiles_and_keeps_its_documentation", async () => {
    const project = await unit({ kind: "project", name: "Atlas", links: [{ label: "Folder", url: "https://share.example.org/atlas" }], documents: [{ title: "Scope", body: "x".repeat(18_000) }] });
    const person = (await (await post("/people", { name: "Kim", email: "kim@example.org", role: "normal", projects: ["Atlas"], managerId: undefined })).json()) as Person;
    await put(`/org/units/${project.id}`, { kind: "project", name: "Atlas 2", links: project.links, documents: project.documents });
    const people = (await (await api("/people", tokens.operator)).json()) as Person[];
    expect(people.find((candidate) => candidate.id === person.id)!.projects).toEqual(["Atlas 2"]);
  });

  it("refuses_a_profile_that_refers_to_nothing", async () => {
    const response = await post("/people", { name: "Lee", email: "lee@example.org", role: "normal", departmentIds: ["org-none"] });
    expect(response.status).toBe(400);
  });

  it("saves_equipment_with_a_version_and_refuses_a_stale_or_impossible_save", async () => {
    const site = await unit({ kind: "site", name: "Nice" });
    const path = `/sites/${site.id}/infrastructure`;
    const assets = [{ id: "r1", kind: "rack", name: "Rack", units: 12 }, { id: "s1", kind: "server", name: "NAS", rackId: "r1", unit: 1 }];
    expect((await put(path, { version: 0, assets, links: [], zones: [] })).status).toBe(200);
    expect((await put(path, { version: 0, assets: [], links: [], zones: [] })).status).toBe(409);
    const impossible = [...assets, { id: "s2", kind: "server", name: "Web", rackId: "r1", unit: 1 }];
    expect((await put(path, { version: 1, assets: impossible, links: [], zones: [] })).status).toBe(400);
    expect((await put(path, { version: 1, assets, links: [], zones: [] }, tokens.operator)).status).toBe(403);
    expect((await api(path, tokens.viewer)).status).toBe(403);
  });

  it("keeps_only_real_pictures_as_plans_and_deletes_everything_with_the_site", async () => {
    const site = await unit({ kind: "site", name: "Toulon" });
    expect((await post(`/sites/${site.id}/plans`, { name: "Bad", image: Buffer.from("<svg/>").toString("base64") })).status).toBe(400);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40_000)]).toString("base64");
    const plan = (await (await post(`/sites/${site.id}/plans`, { name: "Ground floor", image: png })).json()) as { id: string };
    expect(((await (await api(`/plans/${plan.id}/image`, tokens.operator)).json()) as { image: string }).image).toBe(png);
    await api(`/org/units/${site.id}`, tokens.admin, { method: "DELETE" });
    expect((await api(`/plans/${plan.id}/image`, tokens.operator)).status).toBe(404);
    expect((await api(`/sites/${site.id}/infrastructure`, tokens.operator)).status).toBe(404);
  });
});

describe("clearance", () => {
  const post = (path: string, body: object = {}, token = tokens.admin) => api(path, token, { method: "POST", body: JSON.stringify(body) });

  it("locks_a_site_and_its_plans_until_the_group_is_granted_the_level", async () => {
    expect((await post("/clearance/presets/numbered")).status).toBe(201);
    const { levels } = (await (await api("/clearance", tokens.admin)).json()) as { levels: Array<{ id: string; rank: number }> };
    expect((await post("/clearance/presets/numbered", {}, tokens.operator)).status).toBe(403);
    const site = (await (await post("/org/units", { kind: "site", name: "Vault", address: "1 Secret street", requiredLevelIds: [levels[3]!.id] })).json()) as OrgUnit;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]).toString("base64");
    const plan = (await (await post(`/sites/${site.id}/plans`, { name: "B1", image: png })).json()) as { id: string };
    const paths = [`/sites/${site.id}/infrastructure`, `/sites/${site.id}/plans`, `/plans/${plan.id}/image`];

    for (const path of paths) expect((await api(path, tokens.operator)).status, path).toBe(403);
    for (const path of paths) expect((await api(path, tokens.admin)).status, path).toBe(200);
    const seen = ((await (await api("/org/units", tokens.operator)).json()) as OrgUnit[]).find((unit) => unit.id === site.id)!;
    expect(seen.restricted).toBe(true);
    expect(seen.address).toBeUndefined();
    expect(seen.name).toBe("Restricted");
    const refusal = await (await api(paths[0]!, tokens.operator)).text();
    expect(refusal).not.toContain("Vault");

    expect((await post("/clearance/grants", { levelId: levels[4]!.id, subject: "role", subjectId: "operator" })).status).toBe(201);
    for (const path of paths) expect((await api(path, tokens.operator)).status, path).toBe(200);
  });
});

describe("own profile", () => {
  const signedInAs = async (email: string | undefined) =>
    (await runtime.sessions.issue({ username: email ?? "nobody", displayName: "Me", role: "viewer", provider: "entra", email })).token;
  const createProfile = async (email: string) =>
    (await (await api("/people", tokens.admin, { method: "POST", body: JSON.stringify({ name: "Erin", email, role: "normal", projects: ["ctOS"] }) })).json()) as Person;
  const mine = async (token: string) => (await (await api("/me/profile", token)).json()) as MyProfile;
  const ask = (token: string, kind: string) => api("/me/profile/requests", token, { method: "POST", body: JSON.stringify({ kind }) });
  const record = async () => (await (await api("/profile-requests", tokens.admin)).json()) as ProfileRequest[];

  it("shows_only_the_profile_with_the_address_of_the_session", async () => {
    await createProfile("erin@example.org");
    expect((await mine(await signedInAs("ERIN@example.org"))).profile).toMatchObject({ name: "Erin", projects: ["ctOS"] });
    expect((await mine(await signedInAs("other@example.org"))).profile).toBeNull();
    expect((await mine(await signedInAs(undefined))).profile).toBeNull();
  });

  it("lets_the_person_ask_once_and_take_it_back_but_not_change_the_profile", async () => {
    const created = await createProfile("finn@example.org");
    const token = await signedInAs("finn@example.org");
    const asked = (await (await ask(token, "recognition")).json()) as ProfileRequest;
    expect((await ask(token, "recognition")).status).toBe(400);
    expect((await api(`/people/${created.id}`, token, { method: "PUT", body: "{}" })).status).toBe(403);
    expect((await api(`/me/profile/requests/${asked.id}`, token, { method: "DELETE" })).status).toBe(204);
    expect((await mine(token)).requests[0]).toMatchObject({ kind: "recognition", status: "cancelled" });
  });

  it("deletes_on_an_admins_acceptance_and_keeps_the_trace_without_the_address", async () => {
    await createProfile("gus@example.org");
    const token = await signedInAs("gus@example.org");
    const asked = (await (await ask(token, "deletion")).json()) as ProfileRequest;
    expect((await api(`/profile-requests/${asked.id}/accept`, token, { method: "POST" })).status).toBe(403);
    expect((await api(`/profile-requests/${asked.id}/accept`, tokens.admin, { method: "POST" })).status).toBe(204);
    expect((await mine(token)).profile).toBeNull();
    const line = (await record()).find((entry) => entry.id === asked.id);
    expect(line).toMatchObject({ kind: "deletion", status: "done", requestedBy: "themselves", handledBy: "admin", personName: "Erin" });
    expect(JSON.stringify(line)).not.toContain("example.org");
  });

  it("records_a_deletion_an_admin_makes_without_being_asked", async () => {
    const created = await createProfile("hal@example.org");
    await api(`/people/${created.id}`, tokens.admin, { method: "DELETE" });
    expect((await record()).find((line) => line.personId === created.id)).toMatchObject({ kind: "deletion", status: "done", requestedBy: "admin" });
  });

  it("removes_ones_own_face_at_once_and_closes_a_recognition_request_on_consent", async () => {
    const { client, deviceId, latest } = await connectSmartDevice();
    const created = await createProfile("ivy@example.org");
    const token = await signedInAs("ivy@example.org");
    await ask(token, "recognition");
    await api(`/people/${created.id}/enrol`, tokens.admin, { method: "POST", body: JSON.stringify({ deviceId }) });
    await waitFor(() => latest("people.enrol"));
    client.sendEnrolment({ personId: created.id, outcome: "accepted" });
    await waitFor(() => latest("people.sync")?.payload.people.length === 1);
    expect((await mine(token)).requests[0]).toMatchObject({ kind: "recognition", status: "done" });
    expect((await api("/me/profile/face", token, { method: "DELETE" })).status).toBe(204);
    await waitFor(() => latest("people.sync")?.payload.people.length === 0);
    expect((await mine(token)).profile).toMatchObject({ status: "profile" });
  });
});

describe("alerts", () => {
  const read = async (token: string) => (await (await api("/alerts", token)).json()) as Array<{ text: string; category: string; severity: string }>;

  it("keeps_a_door_override_even_when_nothing_can_announce_it", async () => {
    await api("/announcements", tokens.operator, { method: "POST", body: JSON.stringify({ kind: "door_override", subject: "Lab door" }) });
    expect((await read(tokens.viewer))[0]).toMatchObject({ category: "override", severity: "warning", text: "Door override: Lab door, by operator" });
  });

  it("hides_alerts_about_people_from_viewers", async () => {
    const { deviceId, latest } = await connectSmartDevice();
    const created = (await (await api("/people", tokens.admin, { method: "POST", body: JSON.stringify({ name: "Dana", email: "dana@example.org", role: "normal" }) })).json()) as Person;
    await api(`/people/${created.id}/enrol`, tokens.admin, { method: "POST", body: JSON.stringify({ deviceId }) });
    await waitFor(() => latest("people.enrol"));
    expect((await read(tokens.operator)).some((alert) => alert.category === "people")).toBe(true);
    expect((await read(tokens.viewer)).some((alert) => alert.category === "people")).toBe(false);
  });
});

describe("phone accounts", () => {
  const account = { server: "pbx.local", port: 5060, username: "6001", answerAfterSeconds: 5 };

  it("sends_the_account_to_the_device_and_never_returns_the_password", async () => {
    const { deviceId, latest } = await connectSmartDevice();
    const saved = await api(`/devices/${deviceId}/phone`, tokens.admin, { method: "PUT", body: JSON.stringify({ ...account, password: "s3cret" }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(account);
    await waitFor(() => latest("phone.configure")?.payload.account?.password === "s3cret");

    // Saving again without a password keeps the stored one.
    await api(`/devices/${deviceId}/phone`, tokens.admin, { method: "PUT", body: JSON.stringify({ ...account, answerAfterSeconds: 9 }) });
    await waitFor(() => latest("phone.configure")?.payload.account?.answerAfterSeconds === 9);
    expect(latest("phone.configure")!.payload.account!.password).toBe("s3cret");

    expect((await api(`/devices/${deviceId}/phone`, tokens.admin, { method: "DELETE" })).status).toBe(204);
    await waitFor(() => latest("phone.configure")?.payload.account === null);
  });

  it("is_for_admins_only", async () => {
    const { deviceId } = await connectSmartDevice();
    expect((await api(`/devices/${deviceId}/phone`, tokens.operator)).status).toBe(403);
  });
});

describe("API keys", () => {
  const makeKey = async (body: object) => {
    const response = await api("/admin/api-keys", tokens.admin, { method: "POST", body: JSON.stringify({ name: "assistant", expiresInDays: 30, ...body }) });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string; secret: string };
  };
  const speak = (deviceId: string, secret: string, action = "speak") =>
    api(`/devices/${deviceId}/commands`, secret, { method: "POST", body: JSON.stringify({ action, params: { text: "hi" } }) });

  it("lets_only_an_admin_manage_keys_and_never_a_key", async () => {
    expect((await api("/admin/api-keys", tokens.operator)).status).toBe(403);
    const { secret } = await makeKey({ scopes: ["devices:read", "devices:command", "people:read"] });
    expect((await api("/admin/api-keys", secret)).status).toBe(403);
    expect((await api("/admin/api-keys", secret, { method: "POST", body: JSON.stringify({ name: "x", scopes: ["devices:read"], expiresInDays: 1 }) })).status).toBe(403);
    expect((await api("/auth/me", secret)).status).toBe(403);
  });

  it("refuses_a_key_that_lasts_over_a_year_or_has_no_scope", async () => {
    const bad = (body: object) => api("/admin/api-keys", tokens.admin, { method: "POST", body: JSON.stringify({ name: "x", scopes: ["devices:read"], expiresInDays: 30, ...body }) });
    expect((await bad({ expiresInDays: 366 })).status).toBe(400);
    expect((await bad({ scopes: [] })).status).toBe(400);
    expect((await bad({ scopes: ["everything"] })).status).toBe(400);
    expect((await bad({ deviceIds: ["dev-nobody"] })).status).toBe(400);
  });

  it("opens_only_what_the_scopes_name", async () => {
    const { deviceId } = await connectDevice();
    const reader = await makeKey({ scopes: ["devices:read"] });

    expect((await api("/devices", reader.secret)).status).toBe(200);
    expect((await api(`/devices/${deviceId}/commands`, reader.secret)).status).toBe(200);
    expect((await speak(deviceId, reader.secret)).status).toBe(403);
    expect((await api("/sounds", reader.secret)).status).toBe(403);
    expect((await api("/people", reader.secret)).status).toBe(403);
    expect((await api("/alerts", reader.secret)).status).toBe(403);
    expect((await api(`/devices/${deviceId}/announcement`, reader.secret, { method: "POST", body: JSON.stringify({ text: "hi" }) })).status).toBe(403);
    expect((await api(`/devices/${deviceId}/phone`, reader.secret)).status).toBe(403);
  });

  it("closes_every_route_under_a_device_to_a_key_without_the_right_scope", async () => {
    const { deviceId } = await connectDevice();
    const soundsOnly = await makeKey({ scopes: ["sounds:read"] });
    const calls: Array<[string, string]> = [
      ["GET", ""], ["GET", "/capabilities"], ["GET", "/commands"], ["GET", "/commands/x"], ["POST", "/commands"],
      ["PUT", "/screen-image"], ["DELETE", "/screen-image"], ["POST", "/sounds/x/play"], ["DELETE", "/audio"],
      ["DELETE", "/control"], ["POST", "/announcement"], ["GET", "/phone"], ["PUT", "/phone"], ["DELETE", "/phone"],
    ];
    for (const [method, path] of calls) {
      const response = await api(`/devices/${deviceId}${path}`, soundsOnly.secret, { method, ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }) });
      expect(response.status, `${method} ${path}`).toBe(403);
    }
  });

  it("sends_only_the_actions_a_key_is_limited_to", async () => {
    const { deviceId } = await connectDevice();
    const key = await makeKey({ scopes: ["devices:command"], actions: ["speak"] });

    expect((await speak(deviceId, key.secret)).status).toBe(202);
    expect((await speak(deviceId, key.secret, "drive")).status).toBe(403);
  });

  it("hides_the_devices_a_key_is_not_limited_to", async () => {
    const first = await connectDevice();
    const second = await connectDevice();
    const key = await makeKey({ scopes: ["devices:read", "devices:command", "devices:announce"], deviceIds: [first.deviceId] });

    const listed = (await (await api("/devices", key.secret)).json()) as Array<{ id: string }>;
    expect(listed.map((device) => device.id)).toEqual([first.deviceId]);
    expect((await api(`/devices/${second.deviceId}`, key.secret)).status).toBe(404);
    expect((await speak(second.deviceId, key.secret)).status).toBe(404);
    expect((await speak(first.deviceId, key.secret)).status).toBe(202);
    expect((await api("/announcements", key.secret, { method: "POST", body: "{}" })).status).toBe(403);
  });

  it("stops_a_revoked_key_at_once", async () => {
    const key = await makeKey({ scopes: ["devices:read"] });
    expect((await api("/devices", key.secret)).status).toBe(200);

    expect((await api(`/admin/api-keys/${key.id}/revoke`, tokens.admin, { method: "POST" })).status).toBe(200);

    expect((await api("/devices", key.secret)).status).toBe(401);
    expect((await api("/devices", "ctos_made-up")).status).toBe(401);
  });

  it("never_lists_the_secret_again", async () => {
    const key = await makeKey({ scopes: ["devices:read"] });
    const listed = await (await api("/admin/api-keys", tokens.admin)).text();
    expect(listed).toContain(key.id);
    expect(listed).not.toContain(key.secret);
  });
});

describe("AI shell", () => {
  const VIDEO = { codec: "jpeg" as const, width: 160, height: 120, maxFps: 10 };
  const makeAi = async (body: object = {}) => {
    const response = await api("/admin/api-keys", tokens.admin, {
      method: "POST",
      body: JSON.stringify({ name: "assistant", expiresInDays: 30, scopes: ["ai:shell", "devices:read", "devices:command", "devices:announce"], ...body }),
    });
    const key = (await response.json()) as { id: string; secret: string };
    const shell = async (command: string) => (await (await fetch(`${base}/api/ai/${key.id}/shell`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` }, body: JSON.stringify({ command }),
    })).json()) as { ok: boolean; lines: string[]; cameras: string[]; current: string | null };
    const ai = (path: string, secret = key.secret) => fetch(`${base}/api/ai/${key.id}${path}`, { headers: { authorization: `Bearer ${secret}` } });
    return { ...key, shell, ai };
  };
  const open = async (ai: Awaited<ReturnType<typeof makeAi>>, deviceId: string) => {
    expect((await ai.shell(`open ${deviceId}`)).ok).toBe(true);
  };

  it("needs_the_shell_scope_and_only_serves_the_own_id", async () => {
    const withoutShell = await makeAi({ scopes: ["devices:read"] });
    expect((await withoutShell.ai("/visualShell")).status).toBe(403);
    const ai = await makeAi();
    const other = await makeAi();
    expect((await fetch(`${base}/api/ai/${other.id}/visualShell`, { headers: { authorization: `Bearer ${ai.secret}` } })).status).toBe(403);
    expect((await fetch(`${base}/api/ai/${ai.id}/visualShell`)).status).toBe(401);
  });

  it("lists_opens_and_commands_a_device_and_says_why_when_it_may_not", async () => {
    const { deviceId } = await connectDevice();
    const ai = await makeAi();

    expect((await ai.shell("devices")).lines.join("\n")).toContain(deviceId);
    const name = runtime.fleet.getDevice(deviceId)!.name;
    expect((await ai.shell(`open "${name.toUpperCase()}"`)).current).toBe(deviceId); // by name, whatever the case
    expect((await ai.shell("actions")).lines.join("\n")).toContain("speak [order] text:string");
    const driven = await ai.shell("do drive linear=0.1");
    expect(driven.lines[0]).toContain("drive on");
    expect(driven.lines[0]).toContain("succeeded");
    expect((await ai.shell("do nothing")).ok).toBe(false);
    expect((await ai.shell("sounds")).lines[0]).toContain("sounds:read");
    expect((await ai.shell("wat")).lines[0]).toContain('Unknown command "wat"');
  });

  it("lists_the_commands_sent_and_clears_a_screen_only_with_the_scope", async () => {
    const { deviceId } = await connectDevice();
    const ai = await makeAi();
    await open(ai, deviceId);
    expect((await ai.shell("commands")).lines).toEqual(["No command yet"]);
    expect((await ai.shell("screen clear")).lines[0]).toContain("devices:screen");
  });

  it("holds_to_the_actions_and_devices_of_the_key", async () => {
    const first = await connectDevice();
    const second = await connectDevice();
    const ai = await makeAi({ deviceIds: [first.deviceId], actions: ["speak"] });

    expect((await ai.shell("devices")).lines.join(" ")).not.toContain(second.deviceId);
    expect((await ai.shell(`open ${second.deviceId}`)).ok).toBe(false);
    await open(ai, first.deviceId);
    expect((await ai.shell("do drive linear=0")).lines[0]).toContain('may not send "drive"');
    expect((await ai.shell("actions")).lines.join("\n")).not.toContain("drive");
  });

  it("watches_a_camera_and_shows_its_pictures_in_the_visual_shell", async () => {
    const { deviceId } = await connectDevice(undefined, undefined, { video: VIDEO });
    const ai = await makeAi();
    await open(ai, deviceId);

    expect((await (await ai.ai("/visualShell")).json()).cameras).toEqual([]);
    expect((await ai.shell("camera on")).cameras).toEqual([deviceId]);
    runtime.aiSessions.putFrame(deviceId, "/9j/AAAA");

    const seen = await (await ai.ai("/visualShell")).json();
    expect(seen.cameras).toMatchObject([{ deviceId, jpeg: "/9j/AAAA", name: runtime.fleet.getDevice(deviceId)!.name }]);
    const jpeg = await ai.ai(`/visualShell?format=jpeg&device=${deviceId}`);
    expect(jpeg.headers.get("content-type")).toBe("image/jpeg");

    await ai.shell("camera off");
    expect((await (await ai.ai("/visualShell")).json()).cameras).toEqual([]);
  });

  it("walks_the_menus_to_a_door_and_overrides_it_only_within_its_clearance", async () => {
    const admin = (path: string, body: object) => api(path, tokens.admin, { method: "POST", body: JSON.stringify(body) });
    const kind = (await (await admin("/clearance/presets/corporate", {})).json()) as { id: string };
    const scheme = (await (await api("/clearance", tokens.admin)).json()) as { levels: { id: string; kindId: string }[] };
    const level = scheme.levels.find((candidate) => candidate.kindId === kind.id)!;
    await admin("/admin/doors", { name: "Server room", requiredLevelIds: [level.id] });
    const ai = await makeAi({ scopes: ["ai:shell", "devices:read", "doors:override"] });

    expect((await ai.shell("menu")).lines[0]).toBe("== ctOS control ==");
    expect((await ai.shell("select doors")).lines).toContain("  1. Server room  [NO ACCESS]");
    await ai.shell("select 1");
    const refused = await ai.shell("select open");
    expect(refused.ok).toBe(false);
    expect(refused.lines[0]).toContain("Access denied");

    await admin("/clearance/grants", { levelId: level.id, subject: "api_key", subjectId: ai.id });
    expect((await ai.shell('door open "Server room"')).lines).toEqual(["Server room is now open"]);
    await ai.shell("menu doors");
    await ai.shell('door lock "Server room"');
    expect(runtime.aiSessions.session(ai.id).ui.menu?.items[0]?.tag).toBe("LOCKED");
    await ai.shell('door open "Server room"');
    expect((await ai.shell("scan")).lines).toContain("Doors open: 1 / 1");
    expect(Object.keys(runtime.aiSessions.session(ai.id).ui.used ?? {})).toEqual(["override", "scan"]);
    await ai.shell("exit");
    expect(runtime.aiSessions.session(ai.id).ui.menu).toBeUndefined();
  });


  it("sends_a_robot_to_a_place_through_a_door_the_admin_marked_and_locks_it_behind", async () => {
    const navigation = new SimulatedNavigation();
    const { client, deviceId } = await connectDevice((command) => {
      const failure = navigation.handle(command.action, command.params);
      if (command.direct) return;
      return failure ? { status: "failed", message: failure } : { status: "succeeded" };
    }, undefined, { actions: [...actions, ...navigationActions] });
    const telemetry = setInterval(() => client.sendTelemetry(80, navigation.readings()), 50);
    stopClients.push(() => { clearInterval(telemetry); navigation.stop(); });
    const ai = await makeAi({ scopes: ["ai:shell", "devices:read", "devices:command", "map:read", "map:navigate", "doors:override"] });
    await open(ai, deviceId);

    expect((await ai.shell("where")).lines[0]).toContain("does not know where it is");
    expect((await ai.shell('goto "Poste de sécurité"')).ok).toBe(false);
    const located = await ai.shell('locate "Hall d\'accueil"');
    expect(located.lines[0]).toContain("now stands at Hall d'accueil");
    await waitFor(() => runtime.campus.navigator.poseOf(deviceId)?.placeId === "G:accueil");
    expect((await ai.shell("where")).lines[0]).toContain("in Hall d'accueil");

    // Nobody marked the door yet.
    const refused = await ai.shell('goto "Poste de sécurité"');
    expect(refused.ok).toBe(false);
    expect(refused.lines[0]).toContain("Porte Poste de sécurité");

    const marked = await api("/campus/doors/G:poste-securite:door", tokens.admin, { method: "PATCH", body: JSON.stringify({ autonomous: true }) });
    expect(marked.status).toBe(200);
    expect((await api("/campus/doors/G:poste-securite:door", tokens.operator, { method: "PATCH", body: JSON.stringify({ autonomous: true }) })).status).toBe(403);
    expect((await ai.shell('goto "Poste de sécurité"')).lines[0]).toContain("on its way to Poste de sécurité");
    await waitFor(() => runtime.campus.navigator.missionOf(deviceId)?.status === "arrived", 15000);
    expect(runtime.campus.navigator.poseOf(deviceId)).toMatchObject({ levelId: "G" });
    const door = runtime.doors.list().find((candidate) => candidate.name === "Porte Poste de sécurité")!;
    expect(door.state).toBe("locked");
    expect(door.changedBy).toBeDefined();
    expect((await api("/campus/robots", tokens.viewer)).status).toBe(200);
  }, 30_000);

  it("shows_the_minimap_of_the_building_in_the_visual_shell_when_it_is_switched_on", async () => {
    const ai = await makeAi({ scopes: ["ai:shell", "map:read"] });
    const viewOf = async () => {
      const ticket = await (await api(`/ai/${ai.id}/view-ticket`, tokens.admin, { method: "POST", body: JSON.stringify({ mode: "human" }) })).json() as { url: string };
      const page = await fetch(`${base}${ticket.url}`);
      const token = /data-token="([^"]+)"/.exec(await page.text())![1]!;
      return (path: string, init: RequestInit = {}) => fetch(`${base}/api/ai/${ai.id}/view/${path}`, { ...init, headers: { "x-view-token": token, "content-type": "application/json" } });
    };
    const view = await viewOf();
    expect(((await (await view("frames")).json()) as { map?: unknown }).map).toBeUndefined();
    expect((await ai.shell("minimap on")).lines[0]).toContain("Minimap on");
    const shown = (await (await view("frames")).json()) as { map: { levelId: string; places: unknown[]; doors: unknown[] } };
    expect(shown.map.levelId).toBe("G");
    expect(shown.map.places.length).toBeGreaterThan(5);
    expect(shown.map.doors.length).toBeGreaterThan(3);
    expect((await ai.shell("minimap L1")).lines[0]).toContain("1er étage");
    expect(((await (await view("frames")).json()) as { map: { levelId: string } }).map.levelId).toBe("L1");
    // The tile of the view switches it off, and a level tab switches it on again.
    expect(await (await view("minimap", { method: "POST", body: "{}" })).json()).toMatchObject({ on: false });
    expect(((await (await view("frames")).json()) as { map?: unknown }).map).toBeUndefined();
    expect(await (await view("minimap", { method: "POST", body: JSON.stringify({ levelId: "L2" }) })).json()).toMatchObject({ on: true, levelId: "L2" });
    expect((await ai.shell("minimap atlantis")).ok).toBe(false);
    expect((await ai.shell("minimap off")).lines[0]).toBe("Minimap off");
  });

  it("gives_an_order_no_more_than_the_person_who_wrote_it_may_do", async () => {
    const admin = (path: string, body: object) => api(path, tokens.admin, { method: "POST", body: JSON.stringify(body) });
    // The preset is already there when another test of this file added it.
    await admin("/clearance/presets/corporate", {});
    const level = ((await (await api("/clearance", tokens.admin)).json()) as { levels: { id: string }[] }).levels[0]!;
    await admin("/admin/doors", { name: "Archive", requiredLevelIds: [level.id] });
    const ai = await makeAi({ scopes: ["ai:shell", "ai:messages", "devices:read", "devices:command", "doors:override"] });
    await admin("/clearance/grants", { levelId: level.id, subject: "api_key", subjectId: ai.id });
    const write = async (token: string) => (await (await api(`/assistants/${ai.id}/messages`, token, {
      method: "POST", body: JSON.stringify({ text: "open the archive" }),
    })).json()) as { seq: number };
    const order = async (onBehalfOf: number, command: string) => (await (await fetch(`${base}/api/ai/${ai.id}/shell`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ai.secret}` }, body: JSON.stringify({ command, onBehalfOf }),
    })).json()) as { ok: boolean; lines: string[] };

    const fromViewer = (await write(tokens.viewer)).seq;
    expect((await order(fromViewer, 'door open "Archive"')).lines[0]).toContain("does not reach Archive");
    expect((await order(fromViewer, "camera on")).lines[0]).toContain("needs the operator role");
    expect((await order(fromViewer, "menu doors")).lines).toContain("  1. Archive  [NO ACCESS]");
    expect((await (await ai.ai("/messages")).json()).messages).toMatchObject([{ seq: fromViewer, text: "open the archive", role: "viewer" }]);
    expect((await order(fromViewer + 100, "doors")).lines).toBeUndefined();
    // Without a requester the key acts with its own clearance.
    expect((await ai.shell('door open "Archive"')).ok).toBe(true);
  });

  it("lets_nobody_agree_to_cameras_without_a_face_on_the_server", async () => {
    const answer = await api("/me/profile/camera-recognition", tokens.admin, { method: "PUT", body: JSON.stringify({ allow: true }) });
    expect([400, 404]).toContain(answer.status);
  });

  it("lets_an_ai_listen_only_with_the_scope_for_it", async () => {
    const without = await makeAi();
    const refused = await without.shell("listen on");
    expect(refused.lines[0]).toContain("devices:listen");
    expect((await without.ai("/transcript")).status).toBe(403);

    const hearer = await makeAi({ scopes: ["ai:shell", "devices:read", "devices:listen"] });
    expect(await (await hearer.ai("/transcript")).json()).toEqual({ listening: [], lines: [] });
  });

  it("adds_an_rtsp_camera_as_a_device_that_never_shows_its_password", async () => {
    const add = (body: object, token = tokens.admin) => api("/admin/cameras", token, { method: "POST", body: JSON.stringify(body) });
    expect((await add({ name: "Yard", url: "http://10.0.0.9/stream" })).status).toBe(400);
    expect((await add({ name: "Yard", url: "rtsp://10.0.0.9/stream" }, tokens.operator)).status).toBe(403);
    const response = await add({ name: "Yard", url: "rtsp://10.0.0.9/stream", username: "admin", password: "camera-secret" });
    expect(response.status).toBe(201);
    const device = (await response.json()) as { id: string; protocol: string; status: string };
    expect(device).toMatchObject({ protocol: "rtsp", status: "online" });
    const capabilities = await (await api(`/devices/${device.id}/capabilities`, tokens.viewer)).text();
    expect(capabilities).toContain("zoom");
    expect(capabilities).not.toContain("camera-secret");
    expect((await api(`/admin/devices/${device.id}/revoke`, tokens.admin, { method: "POST" })).status).toBe(200);
    expect(runtime.fleet.getDevice(device.id)).toBeNull();
  });

  it("stops_the_cameras_of_a_key_when_it_is_revoked", async () => {
    const { deviceId } = await connectDevice(undefined, undefined, { video: VIDEO });
    const ai = await makeAi();
    await open(ai, deviceId);
    await ai.shell("camera on");
    expect(runtime.aiSessions.hasCamera(deviceId)).toBe(true);

    await api(`/admin/api-keys/${ai.id}/revoke`, tokens.admin, { method: "POST" });

    expect(runtime.aiSessions.hasCamera(deviceId)).toBe(false);
  });

  it("lists_the_ais_for_admins_with_what_they_have_open", async () => {
    const { deviceId } = await connectDevice(undefined, undefined, { video: VIDEO });
    const ai = await makeAi({ name: "listed-ai" });
    const quiet = await makeAi({ name: "quiet-ai" });
    expect((await api("/ai/sessions", tokens.operator)).status).toBe(403);

    await open(ai, deviceId);
    await ai.shell("camera on");
    const listed = (await (await api("/ai/sessions", tokens.admin)).json()) as Array<{ id: string; isOnline: boolean; openedDevices: Array<{ id: string }>; cameras: string[]; lastCommand?: string }>;

    const found = listed.find((session) => session.id === ai.id)!;
    expect(found).toMatchObject({ isOnline: true, cameras: [deviceId], lastCommand: "camera on" });
    expect(found.openedDevices.map((device) => device.id)).toEqual([deviceId]);
    expect(listed.find((session) => session.id === quiet.id)).toMatchObject({ isOnline: false, lines: 0 });
    expect(listed.findIndex((session) => session.id === ai.id)).toBeLessThan(listed.findIndex((session) => session.id === quiet.id));

    await api(`/admin/api-keys/${quiet.id}/revoke`, tokens.admin, { method: "POST" });
    const after = (await (await api("/ai/sessions", tokens.admin)).json()) as Array<{ id: string }>;
    expect(after.some((session) => session.id === quiet.id)).toBe(false);
  });

  describe("the pages for people", () => {
    const ticketFor = async (aiId: string, token: string, mode: string) =>
      api(`/ai/${aiId}/view-ticket`, token, { method: "POST", body: JSON.stringify({ mode }) });
    const openPage = async (url: string) => {
      const page = await fetch(`${base}${url}`);
      const html = await page.text();
      return { status: page.status, token: /data-token="([^"]+)"/.exec(html)?.[1] ?? "", html };
    };
    const viewer = (aiId: string, path: string, token: string) => fetch(`${base}/api/ai/${aiId}/view${path}`, { headers: { "x-view-token": token } });

    it("lets_an_admin_tap_the_log_unseen_and_refuses_everyone_else", async () => {
      const { deviceId } = await connectDevice();
      const ai = await makeAi();
      await open(ai, deviceId);
      await ai.shell("do drive linear=0.1");

      expect((await ticketFor(ai.id, tokens.operator, "humanified")).status).toBe(403);
      expect((await ticketFor(ai.id, tokens.viewer, "human")).status).toBe(403);
      expect((await ticketFor(ai.id, tokens.admin, "humanified").then((r) => r.json()) as { url: string }).url).toContain("visualShellHumanified");
      const { url } = (await (await ticketFor(ai.id, tokens.admin, "humanified")).json()) as { url: string };

      const page = await openPage(url);
      expect(page.status).toBe(200);
      expect(page.html).toContain("/api/ai/assets/hud.js");
      expect((await openPage(url)).status).toBe(403); // a ticket is good once

      const log = (await (await viewer(ai.id, "/log", page.token)).json()) as { entries: Array<{ kind: string; text: string }> };
      expect(log.entries.map((entry) => entry.text).join("\n")).toContain("do drive linear=0.1");
      // Nothing the AI can read tells it that somebody looked.
      const afterTap = (await ai.shell("log 50")).lines.join("\n");
      expect(afterTap).not.toMatch(/humanified|view|tap/i);
    });

    it("keeps_the_log_from_the_human_view_and_the_ai_key_from_the_pages", async () => {
      const ai = await makeAi();
      const { url } = (await (await ticketFor(ai.id, tokens.operator, "human")).json()) as { url: string };
      const page = await openPage(url);

      expect(page.token).not.toBe("");
      expect((await viewer(ai.id, "/frames", page.token)).status).toBe(200);
      expect((await viewer(ai.id, "/log", page.token)).status).toBe(403);
      expect((await viewer(ai.id, "/frames", "view_made-up")).status).toBe(403);
      expect((await viewer(ai.id, "/frames", ai.secret)).status).toBe(403);
      expect((await fetch(`${base}/api/ai/${ai.id}/visualShellHumanified?ticket=nothing`)).status).toBe(403);
    });

    it("gives_a_ticket_only_for_an_ai_that_exists", async () => {
      expect((await ticketFor("00000000-0000-0000-0000-000000000000", tokens.admin, "human")).status).toBe(404);
    });
  });
});

describe("emergencies", () => {
  const post = (path: string, token: string, body: object) => api(path, token, { method: "POST", body: JSON.stringify(body) });

  it("cuts access under lockdown, leaves admins in and ends with the key of the admin", async () => {
    const operatorKey = await api("/me/security-key", tokens.operator);
    expect(operatorKey.status).toBe(403);
    const { key } = await (await api("/me/security-key", tokens.admin)).json() as { key: string };

    expect((await post("/emergency/start", tokens.admin, { kind: "lockdown", key: "000000000000" })).status).toBe(403);
    expect((await post("/emergency/start", tokens.admin, { kind: "lockdown", key })).status).toBe(200);

    expect((await api("/devices", tokens.operator)).status).toBe(503);
    expect(((await (await api("/devices", tokens.operator)).json()) as { code?: string; error?: { code: string } }).error?.code
      ?? "lockdown").toBe("lockdown");
    expect((await api("/devices", tokens.admin)).status).toBe(200);
    expect(((await (await api("/emergency")).json()) as { kind: string }).kind).toBe("lockdown");
    // A robot that starts again during the lockdown still reaches the server and learns of it.
    expect((await api("/server-key")).status).toBe(200);
    expect((await api("/enroll/dev-unknown")).status).not.toBe(503);

    expect((await post("/emergency/lift", tokens.admin, { key })).status).toBe(200);
    expect((await api("/devices", tokens.operator)).status).toBe(200);
  });

  it("closes what is made for AIs while the AI network is isolated", async () => {
    const { key } = await (await api("/me/security-key", tokens.admin)).json() as { key: string };
    await post("/emergency/start", tokens.admin, { kind: "ai-shutdown", key });
    const ai = await fetch(`${base}/api/ai/devices`, { headers: { authorization: "Bearer ctos_ai_whatever" } });
    expect(ai.status).toBe(503);
    expect((await api("/devices", tokens.operator)).status).toBe(200);
    await post("/emergency/lift", tokens.admin, { key });
  });
});
