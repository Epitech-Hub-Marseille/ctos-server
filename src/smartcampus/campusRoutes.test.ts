import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionUser } from "@ctos/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { MemoryDatabase } from "../db/database.js";
import { createRuntime } from "../server.js";

/** The ctOS link of a campus, as far as ctOS uses it: it answers the state and writes down every call it gets. */
let campus: Server;
const calls: Array<{ method: string; path: string; body: unknown; auth: string | undefined }> = [];
const remote = {
  buildings: [{ id: "b1", code: "A", name: "Building A", address: "" }],
  rooms: [{ id: "r1", buildingId: "b1", code: "A.1", name: "", floor: 0, type: "classroom", status: "free" }],
  roomStatuses: [{ key: "free", label: "Free" }, { key: "closed", label: "Closed" }],
  devices: [
    { id: "d1", type: "display", typeLabel: "Faculty screen", name: "Lobby", mode: "display", groups: [], roomId: null, buildingId: "b1", online: true, lastSeenAt: 1_700_000_000_000, canShowScreens: true, telemetry: {}, ctosScreen: null, emergency: false },
  ],
  emergencies: [],
};

let base: string;
let runtime: Awaited<ReturnType<typeof createRuntime>>;
let tokens: Record<"viewer" | "operator" | "admin", string>;

const api = (path: string, token: string, init: RequestInit = {}) =>
  fetch(`${base}/api/v1${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
const send = (method: string, path: string, token: string, body?: object) => api(path, token, { method, ...(body ? { body: JSON.stringify(body) } : {}) });

beforeAll(async () => {
  campus = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const path = (request.url ?? "").replace("/api/ctos", "").split("?")[0]!;
      calls.push({ method: request.method ?? "GET", path, body: text ? JSON.parse(text) : undefined, auth: request.headers.authorization });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(path === "/state" ? remote : path.endsWith("/screen") ? { screenId: "S1" } : {}));
    });
  });
  await new Promise<void>((resolve) => campus.listen(0, "127.0.0.1", resolve));
  const config = loadConfig({
    LOCAL_USERS: "carol:operator", DATA_DIR: mkdtempSync(join(tmpdir(), "ctos-campus-")),
    SMARTCAMPUS_URL: `http://127.0.0.1:${(campus.address() as AddressInfo).port}`, SMARTCAMPUS_LINK_TOKEN: "sctl_0123456789abcdef_" + "a".repeat(43),
  });
  runtime = await createRuntime(config, new MemoryDatabase());
  await new Promise<void>((resolve) => runtime.server.listen(0, resolve));
  base = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}`;
  const issue = async (role: SessionUser["role"]) => (await runtime.sessions.issue({ username: role, displayName: role, role, provider: "ldap" })).token;
  tokens = { viewer: await issue("viewer"), operator: await issue("operator"), admin: await issue("admin") };
  await runtime.smartCampus.refresh();
});

afterAll(() => {
  runtime.smartCampus.stop();
  runtime.server.closeAllConnections();
  runtime.server.close();
  campus.close();
});

describe("the campus in ctOS", () => {
  it("is for operators and admins, and a viewer sees none of it", async () => {
    expect((await api("/campus", tokens.viewer)).status).toBe(403);
    const snapshot = await (await api("/campus", tokens.operator)).json() as { status: { connected: boolean }; devices: Array<{ id: string; buildingId: string }> };
    expect(snapshot.status.connected).toBe(true);
    expect(snapshot.devices[0]).toMatchObject({ id: "sc:d1", buildingId: "b1" });
  });

  it("reads the campus with the token of the link, and never shows that token to anybody", async () => {
    expect(calls.find((call) => call.path === "/state")?.auth).toMatch(/^Bearer sctl_/);
    expect(JSON.stringify(await (await api("/campus", tokens.admin)).json())).not.toContain("sctl_");
  });

  it("ties a building to a site and departments, for admins", async () => {
    expect((await send("PUT", "/campus/buildings/b1/tie", tokens.operator, { siteId: "site-1", departmentIds: [] })).status).toBe(403);
    const tied = await (await send("PUT", "/campus/buildings/b1/tie", tokens.admin, { siteId: "site-1", departmentIds: ["dep-1"] })).json() as { buildings: Array<{ siteId?: string; departmentIds: string[] }> };
    expect(tied.buildings[0]).toMatchObject({ siteId: "site-1", departmentIds: ["dep-1"] });
  });

  it("restarts a device only for an admin, and names the person", async () => {
    expect((await send("POST", "/campus/devices/sc:d1/restart", tokens.operator, { mode: "app" })).status).toBe(403);
    expect((await send("POST", "/campus/devices/sc:d1/restart", tokens.admin, { mode: "system" })).status).toBe(202);
    expect(calls.findLast((call) => call.path === "/devices/d1/restart")?.body).toEqual({ mode: "system", person: "admin" });
  });

  it("opens a screen for an operator and says no for a device that does not exist", async () => {
    const opened = await send("PUT", "/campus/devices/sc:d1/screen", tokens.operator, { tab: "Notes", kind: "canvas" });
    expect(opened.status).toBe(201);
    expect(((await opened.json()) as { screenId: string }).screenId).toBe("S1");
    expect((await send("PUT", "/campus/devices/sc:nope/screen", tokens.operator, { tab: "Notes", kind: "canvas" })).status).toBe(404);
  });

  it("starts a campus emergency only with the Security Execution Key of the admin, which stays here", async () => {
    const { key } = await (await api("/me/security-key", tokens.admin)).json() as { key: string };
    expect((await send("POST", "/campus/emergencies", tokens.operator, { kind: "fire", key })).status).toBe(403);
    expect((await send("POST", "/campus/emergencies", tokens.admin, { kind: "fire", key: "000000000000" })).status).toBe(403);
    expect(calls.some((call) => call.path === "/emergencies")).toBe(false);
    expect((await send("POST", "/campus/emergencies", tokens.admin, { kind: "fire", key, testMode: true })).status).toBe(201);
    const started = calls.findLast((call) => call.path === "/emergencies");
    expect(started?.body).toMatchObject({ kind: "fire", person: "admin", testMode: true });
    expect(JSON.stringify(calls)).not.toContain(key);
  });

  it("shows an emergency of ctOS on the screens of the campus, and takes it off again", async () => {
    const { key } = await (await api("/me/security-key", tokens.admin)).json() as { key: string };
    const before = calls.length;
    await send("POST", "/emergency/start", tokens.admin, { kind: "ai-shutdown", key });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const opened = calls.slice(before).find((call) => call.path === "/devices/d1/screen" && call.method === "PUT");
    expect(opened?.body).toMatchObject({ tab: "ctOS EMERGENCY", kind: "emergency", title: "EMERGENCY" });
    await send("POST", "/emergency/lift", tokens.admin, { key });
  });
});
