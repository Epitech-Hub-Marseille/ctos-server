import type { SessionUser } from "@ctos/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDatabase } from "../db/database.js";
import { HttpError } from "../auth/errors.js";
import { emergencyScreenOf } from "./emergencyScreen.js";
import { SmartCampusClient } from "./smartCampusClient.js";
import { SmartCampusService } from "./smartCampusService.js";

const state = {
  buildings: [{ id: "b1", code: "A", name: "Building A", address: "1 Rue" }],
  rooms: [{ id: "r1", buildingId: "b1", code: "A.1", name: "", floor: 0, type: "classroom", status: "free" }],
  roomStatuses: [{ key: "free", label: "Free" }],
  devices: [
    { id: "d1", type: "door", typeLabel: "Door unit", name: "A.1 door", mode: "display", groups: [], roomId: "r1", buildingId: "b1", online: true, lastSeenAt: 1_700_000_000_000, canShowScreens: true, telemetry: {}, ctosScreen: null, emergency: false },
    { id: "d2", type: "access", typeLabel: "Access unit", name: "", mode: "access", groups: [], roomId: null, buildingId: null, online: false, lastSeenAt: null, canShowScreens: false, telemetry: {}, ctosScreen: null, emergency: false },
  ],
  emergencies: [],
};
const admin = { username: "ada", displayName: "Ada", role: "admin" } as SessionUser;

function setup(keyOk = true) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/ctos", "");
    calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(path === "/state" ? state : { screenId: "s1" }), { status: 200 });
  }) as unknown as typeof fetch;
  const verify = async () => { if (!keyOk) throw new HttpError(403, "forbidden", "That is not your Security Execution Key"); };
  return { calls, make: async () => SmartCampusService.load(new MemoryDatabase(), new SmartCampusClient("http://campus.test", "sctl_x", fetcher), { verifyKey: verify }) };
}

describe("SmartCampusService", () => {
  it("shows the campus devices with ids that cannot be taken for ctOS devices", async () => {
    const { make } = setup();
    const service = await make();
    await service.refresh();
    const snapshot = service.snapshot();
    expect(snapshot.status.connected).toBe(true);
    expect(snapshot.devices.map((device) => device.id)).toEqual(["sc:d1", "sc:d2"]);
    expect(snapshot.devices[1]!.name).toBe("Access unit");
    expect(snapshot.devices[0]).toMatchObject({ campusId: "d1", buildingId: "b1", canShowScreens: true });
  });

  it("keeps the last good copy and says what went wrong when the campus does not answer", async () => {
    const service = await SmartCampusService.load(new MemoryDatabase(), new SmartCampusClient("http://campus.test", "t", (async () => { throw new Error("down"); }) as unknown as typeof fetch), { verifyKey: async () => undefined });
    await service.refresh();
    expect(service.status()).toMatchObject({ configured: true, connected: false });
    expect(service.status().error).toMatch(/did not answer/);
  });

  it("is not connected when no campus is linked", async () => {
    const service = await SmartCampusService.load(new MemoryDatabase(), null, { verifyKey: async () => undefined });
    expect(service.status()).toMatchObject({ configured: false, connected: false });
    await expect(service.restart("sc:d1", { mode: "app" }, "Ada")).rejects.toThrow();
  });

  it("ties a building to a site and departments, and forgets the tie when it is cleared", async () => {
    const { make } = setup();
    const service = await make();
    await service.refresh();
    await service.tie("b1", { siteId: "site-1", departmentIds: ["dep-1", "dep-1", "dep-2"] });
    expect(service.snapshot().buildings[0]).toMatchObject({ siteId: "site-1", departmentIds: ["dep-1", "dep-2"] });
    await service.tie("b1", { departmentIds: [] });
    expect(service.snapshot().buildings[0]!.siteId).toBeUndefined();
    await expect(service.tie("nope", { departmentIds: [] })).rejects.toThrow(/Unknown building/);
  });

  it("asks the campus to restart a device and names the person", async () => {
    const { make, calls } = setup();
    const service = await make();
    await service.refresh();
    await service.restart("sc:d1", { mode: "system" }, "Ada");
    expect(calls.at(-1)).toEqual({ method: "POST", path: "/devices/d1/restart", body: { mode: "system", person: "Ada" } });
    await expect(service.restart("sc:zzz", { mode: "app" }, "Ada")).rejects.toThrow(/Unknown campus device/);
  });

  it("refuses a screen on a device without a display, and opens one on a device with one", async () => {
    const { make, calls } = setup();
    const service = await make();
    await service.refresh();
    await expect(service.openScreen("sc:d2", { tab: "Notes", kind: "canvas" }, "Ada")).rejects.toThrow(/no screen/);
    await expect(service.openScreen("sc:d1", { tab: "Notes", kind: "canvas" }, "Ada")).resolves.toEqual({ screenId: "s1" });
    expect(calls.find((call) => call.path === "/devices/d1/screen")).toBeTruthy();
  });

  it("starts a campus emergency only with the right key", async () => {
    const wrong = await setup(false).make();
    await wrong.refresh();
    await expect(wrong.startEmergency(admin, "fire", "000", {})).rejects.toThrow(/Security Execution Key/);

    const { make, calls } = setup(true);
    const service = await make();
    await service.refresh();
    await service.startEmergency(admin, "fire", "123456", { testMode: true });
    expect(calls.find((call) => call.path === "/emergencies")?.body).toMatchObject({ kind: "fire", person: "Ada", testMode: true });
    // The key itself never leaves ctOS.
    expect(JSON.stringify(calls)).not.toContain("123456");
  });
});

describe("emergencyScreenOf", () => {
  it("has a box for each emergency of ctOS and nothing for none", () => {
    expect(emergencyScreenOf("lockdown")?.title).toBe("LOCKDOWN");
    expect(emergencyScreenOf("ai-shutdown")?.lines[0]).toBe("AI NETWORK ISOLATION");
    expect(emergencyScreenOf("none")).toBeNull();
  });

  it("carries the alarm of the lockdown and of the AI shutdown to the campus screens", () => {
    expect(emergencyScreenOf("lockdown")?.alarm).toBe("lockdown");
    expect(emergencyScreenOf("ai-shutdown")?.alarm).toBe("shutdown");
  });

  it("takes back what it announced for one purpose, also after a restart, and only that", async () => {
    const database = new MemoryDatabase();
    const calls: Array<{ method: string; path: string }> = [];
    let n = 0;
    const fetcher = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace("/api/ctos", "");
      calls.push({ method: init.method ?? "GET", path });
      return new Response(JSON.stringify(path === "/announcements" ? { announcementId: `A${++n}` } : {}), { status: 200 });
    }) as unknown as typeof fetch;
    const load = () => SmartCampusService.load(database, new SmartCampusClient("http://campus.test", "sctl_x", fetcher), { verifyKey: async () => undefined });
    const first = await load();
    await first.announce({ text: "Warning" }, "ctOS", "warning");
    await first.announce({ text: "Emergency" }, "ctOS", "emergency");
    const again = await load();
    await again.withdrawGroup("emergency", "ctOS");
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path.split("?")[0])).toEqual(["/announcements/A2"]);
    await again.withdrawGroup("emergency", "ctOS");
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  });

  it("sets how loud the alarms are for each kind of device, keeps it, and sends it with the screen of an alarm", async () => {
    const database = new MemoryDatabase();
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace("/api/ctos", "");
      calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(path === "/state" ? state : { screenId: "s1" }), { status: 200 });
    }) as unknown as typeof fetch;
    const load = () => SmartCampusService.load(database, new SmartCampusClient("http://campus.test", "sctl_x", fetcher), { verifyKey: async () => undefined });
    const service = await load();
    await service.refresh();
    expect(service.snapshot().alarmVolumes).toMatchObject({ door: 35 });
    await expect(service.setAlarmVolume("door", 140)).rejects.toThrow();
    await expect(service.setAlarmVolume("hologram", 10)).rejects.toThrow();
    let heard = 0;
    service.onVolumeChange(() => heard++);
    await service.setAlarmVolume("door", 20);
    expect(heard).toBe(1);
    await service.openScreen("sc:d1", { tab: "ctOS EMERGENCY", kind: "emergency", alarm: "lockdown" }, "ctOS");
    expect(calls.findLast((call) => call.path.endsWith("/screen"))?.body).toMatchObject({ alarm: "lockdown", alarmVolume: 20 });
    // A screen without an alarm carries no volume, and a restart of the server keeps the level.
    await service.openScreen("sc:d1", { tab: "Notes", kind: "canvas" }, "Ada");
    expect(calls.findLast((call) => call.path.endsWith("/screen"))?.body).not.toHaveProperty("alarmVolume");
    const again = await load();
    await again.refresh();
    expect(again.snapshot().alarmVolumes.door).toBe(20);
  });

  it("announces on the campus with the priority and the person", async () => {
    const { calls, make } = setup();
    const service = await make();
    await service.announce({ title: "EMERGENCY", text: "Isolated.", priority: "urgent" }, "ctOS");
    expect(calls.find((call) => call.path === "/announcements")).toMatchObject({ method: "POST", body: { text: "Isolated.", priority: "urgent", chime: true, person: "ctOS" } });
  });

  describe("a link made from the console", () => {
    const state = { buildings: [], rooms: [], roomStatuses: [], devices: [], emergencies: [] };
    const answers = (ok: boolean) => vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const good = ok && (init.headers as Record<string, string>).authorization === "Bearer sctl_0123456789abcdef_secretsecret";
      return new Response(JSON.stringify(good ? state : { error: "Invalid ctOS link" }), { status: good ? 200 : 401 });
    });
    afterEach(() => vi.unstubAllGlobals());

    it("is tried before it is kept, and a wrong token leaves nothing behind", async () => {
      answers(false);
      const database = new MemoryDatabase();
      const service = await SmartCampusService.load(database, null, { verifyKey: async () => undefined });
      await expect(service.connect("http://campus.test/", "sctl_0123456789abcdef_secretsecret")).rejects.toThrow(/Invalid ctOS link/);
      expect(service.status().configured).toBe(false);
      expect(await database.collection("campus-link").all()).toEqual([]);
    });

    it("links, survives a restart of the server, never gives the token back, and can be ended", async () => {
      answers(true);
      const database = new MemoryDatabase();
      const service = await SmartCampusService.load(database, null, { verifyKey: async () => undefined });
      await service.connect("http://campus.test/", "sctl_0123456789abcdef_secretsecret");
      expect(service.status()).toMatchObject({ configured: true, connected: true, source: "console", url: "http://campus.test" });
      expect(JSON.stringify(service.snapshot())).not.toContain("secretsecret");
      service.stop();
      const again = await SmartCampusService.load(database, null, { verifyKey: async () => undefined });
      expect(again.status()).toMatchObject({ configured: true, source: "console" });
      await again.disconnect();
      expect(again.status().configured).toBe(false);
      expect(await database.collection("campus-link").all()).toEqual([]);
    });

    it("cannot change a link that the environment sets", async () => {
      const { make } = setup();
      const service = await make();
      await expect(service.connect("http://other.test", "sctl_0123456789abcdef_secretsecret")).rejects.toThrow(/environment/);
      await expect(service.disconnect()).rejects.toThrow(/environment/);
    });
  });
});
