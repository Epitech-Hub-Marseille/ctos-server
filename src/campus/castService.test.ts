import type { CampusDevice, CampusMap, OrgUnit, SessionUser } from "@ctos/contract";
import { describe, expect, it, vi } from "vitest";
import seed from "./marseille-adriana.json" with { type: "json" };
import { CastService, type CastDependencies } from "./castService.js";

const map = seed as unknown as CampusMap;
const admin = { username: "root", displayName: "Root", role: "admin" } as SessionUser;
const operator = { username: "ana", displayName: "Ana", role: "operator" } as SessionUser;
const viewer = { username: "vic", displayName: "Vic", role: "viewer" } as SessionUser;

const screenOf = (id: string, buildingId?: string): CampusDevice => ({ id, campusId: id.slice(3), type: "display", typeLabel: "Display", name: id, mode: "display", groups: [], online: true, canShowScreens: true, emergency: false, telemetry: {}, ...(buildingId ? { buildingId } : {}) }) as unknown as CampusDevice;

function setup(overrides: Partial<CastDependencies> = {}) {
  const frames: unknown[] = [];
  let clock = 1_000;
  const openScreen = vi.fn(async (id: string) => ({ screenId: `screen-of-${id}` }));
  const draw = vi.fn(async () => undefined);
  const closeScreen = vi.fn(async () => undefined);
  const units: OrgUnit[] = [
    { id: "site-a", kind: "site", name: "A" } as OrgUnit,
    { id: "dep-secret", kind: "department", name: "Secret", parentId: "site-a" } as OrgUnit,
  ];
  const deps: CastDependencies = {
    campus: {
      snapshot: () => ({
        buildings: [
          { id: "b-open", name: "Open", departmentIds: [], siteId: "site-a" },
          { id: "b-secret", name: "Secret", departmentIds: ["dep-secret"] },
          { id: "b-untied", name: "Untied", departmentIds: [] },
        ],
        devices: [screenOf("sc:open", "b-open"), screenOf("sc:secret", "b-secret"), screenOf("sc:untied", "b-untied"), { ...screenOf("sc:blank"), canShowScreens: false }],
      }) as never,
      openScreen, draw, closeScreen,
      sendFrames: async (batch) => { frames.push(...batch); return batch.length; },
      placeOf: (id) => (id === "sc:open" ? "G:sortie-1" : undefined),
    },
    // an operator is cleared for the site but not for the secret department
    canView: (_user, unit) => unit.id !== "dep-secret",
    units: () => units,
    map: () => map,
    watch: (deviceId) => (deviceId === "buddy" ? { name: "Buddy", info: "Robot, 87 %", location: "Hall" } : undefined),
    unwatch: vi.fn(),
    shrink: async () => null,
    now: () => clock,
    ...overrides,
  };
  return { service: new CastService(deps), deps, frames, openScreen, draw, closeScreen, tick: (ms: number) => { clock += ms; } };
}

describe("CastService", () => {
  it("opens a live screen with the name, info and place of the robot, and sends it pictures about four times a second", async () => {
    const { service, openScreen, frames, tick } = setup();
    const { cast } = await service.start(operator, { source: { kind: "device", deviceId: "buddy" }, targets: ["sc:open"] });
    expect(openScreen).toHaveBeenCalledWith("sc:open", expect.objectContaining({ kind: "live", header: { name: "Buddy", info: "Robot, 87 %", location: "Hall" } }), "ana");
    service.onDeviceFrame("buddy", "AAAA");
    service.onDeviceFrame("buddy", "BBBB"); // too soon after the first: dropped
    await Promise.resolve();
    tick(300);
    service.onDeviceFrame("buddy", "CCCC");
    await new Promise((resolve) => setImmediate(resolve));
    expect(frames).toEqual([
      { deviceId: "sc:open", screenId: "screen-of-sc:open", data: "AAAA" },
      { deviceId: "sc:open", screenId: "screen-of-sc:open", data: "CCCC" },
    ]);
    expect(cast.targets).toEqual(["sc:open"]);
  });

  it("uses the screens a person is cleared for and names the others with the reason", async () => {
    const { service, openScreen } = setup();
    const { cast, refused } = await service.start(operator, { source: { kind: "screenshare" }, targets: ["sc:open", "sc:secret", "sc:untied", "sc:blank", "sc:ghost"] });
    expect(cast.targets).toEqual(["sc:open"]);
    expect(openScreen).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(refused.map((r) => [r.deviceId, r.reason]))).toMatchObject({
      "sc:secret": expect.stringContaining("clearance"),
      "sc:untied": expect.stringContaining("not tied"),
      "sc:blank": expect.stringContaining("no screen"),
      "sc:ghost": expect.stringContaining("Unknown"),
    });
  });

  it("lets an admin use a screen that is not tied, and refuses a viewer and a request where nothing is allowed", async () => {
    const { service } = setup();
    expect((await service.start(admin, { source: { kind: "screenshare" }, targets: ["sc:untied"] })).cast.targets).toEqual(["sc:untied"]);
    await expect(service.start(viewer, { source: { kind: "screenshare" }, targets: ["sc:open"] })).rejects.toThrow(/operator/);
    await expect(service.start(operator, { source: { kind: "screenshare" }, targets: ["sc:secret"] })).rejects.toThrow(/clearance/);
  });

  it("takes pictures of a screen share only from the person who started it, and stops by closing the screens", async () => {
    const { service, frames, closeScreen, deps } = setup();
    const { cast } = await service.start(operator, { source: { kind: "screenshare" }, targets: ["sc:open"] });
    await expect(service.onScreenshare(cast.id, { ...operator, username: "eve" }, "AAAA")).rejects.toThrow(/somebody else/);
    await service.onScreenshare(cast.id, operator, "AAAA");
    expect(frames).toHaveLength(1);
    await expect(service.stop(cast.id, { ...operator, username: "eve" })).rejects.toThrow(/somebody else/);
    await service.stop(cast.id, operator);
    expect(closeScreen).toHaveBeenCalledWith("sc:open", "ana");
    expect(service.list(admin)).toEqual([]);
    expect(deps.unwatch).not.toHaveBeenCalled();
  });

  it("lets go of the robot when its cast ends, and makes a picture that is too big smaller or drops it", async () => {
    const { service, frames, deps, tick } = setup({ shrink: async () => "SMALL" });
    const { cast } = await service.start(operator, { source: { kind: "device", deviceId: "buddy" }, targets: ["sc:open"] });
    service.onDeviceFrame("buddy", "A".repeat(50_000));
    await new Promise((resolve) => setImmediate(resolve));
    expect(frames).toEqual([{ deviceId: "sc:open", screenId: "screen-of-sc:open", data: "SMALL" }]);
    tick(300);
    await service.stop(cast.id);
    expect(deps.unwatch).toHaveBeenCalledWith("buddy", cast.id);
  });

  it("feeds a screen over its direct link when it has one and the others with frames, and falls back when the link is not open", async () => {
    const direct: Buffer[] = [];
    const peer = { state: "open" as "open" | "connecting" | "failed", send: (jpeg: Buffer) => (direct.push(jpeg), true), close: vi.fn() };
    const open = vi.fn(async () => peer);
    const closeCast = vi.fn();
    const { service, frames, tick, deps } = setup({ rtc: { open, closeCast } });
    // a second screen of another kind is not offered a link
    (deps.campus as { snapshot: () => { devices: CampusDevice[] } }).snapshot = ((original) => () => {
      const snap = original();
      return { ...snap, devices: snap.devices.map((d) => (d.id === "sc:secret" ? { ...d, type: "door" } : d)) };
    })(deps.campus.snapshot as () => { devices: CampusDevice[] });
    const { cast } = await service.start(admin, { source: { kind: "device", deviceId: "buddy" }, targets: ["sc:open", "sc:secret"], transport: "webrtc" });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(cast.id, "sc:open", "screen-of-sc:open", undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.list(admin)[0]!.links).toEqual({ "sc:open": "webrtc", "sc:secret": "frames" });
    service.onDeviceFrame("buddy", "AAAA");
    await new Promise((resolve) => setImmediate(resolve));
    expect(direct).toHaveLength(1);
    expect(frames).toEqual([{ deviceId: "sc:secret", screenId: "screen-of-sc:secret", data: "AAAA" }]);
    // the link drops: the same screen is fed with frames from then on
    peer.state = "failed";
    tick(300);
    service.onDeviceFrame("buddy", "BBBB");
    await new Promise((resolve) => setImmediate(resolve));
    expect(frames.map((f) => `${f.deviceId}:${f.data}`)).toEqual(["sc:secret:AAAA", "sc:open:BBBB", "sc:secret:BBBB"]);
    await service.stop(cast.id);
    expect(closeCast).toHaveBeenCalledWith(cast.id);
  });

  it("gives a direct screen real video, takes the screen share of the console, and gives the feeds back when it ends", async () => {
    const peer = { state: "open" as const, hasVideo: true, send: vi.fn(() => true), close: vi.fn() };
    const open = vi.fn(async () => peer);
    const feed = { subscribe: vi.fn(() => () => undefined), requestKeyframe: vi.fn() };
    const take = vi.fn(() => feed);
    const release = vi.fn();
    let flowing = false;
    const share = { subscribe: vi.fn(() => () => undefined), requestKeyframe: vi.fn(), push: vi.fn(), close: vi.fn(), flowing: () => flowing };
    const { service, frames, tick } = setup({ rtc: { open, closeCast: vi.fn() }, feeds: { take, release }, screenShare: () => share as never });

    const robot = (await service.start(admin, { source: { kind: "device", deviceId: "buddy" }, targets: ["sc:open"], transport: "webrtc" })).cast;
    expect(take).toHaveBeenCalledWith("buddy");
    expect(open).toHaveBeenCalledWith(robot.id, "sc:open", "screen-of-sc:open", feed);
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.list(admin)[0]!.links).toEqual({ "sc:open": "video" });
    // a screen that gets video gets no pictures on top
    service.onDeviceFrame("buddy", "AAAA");
    await new Promise((resolve) => setImmediate(resolve));
    expect(peer.send).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
    await service.stop(robot.id);
    expect(release).toHaveBeenCalledWith("buddy");

    tick(1000);
    const shared = (await service.start(operator, { source: { kind: "screenshare" }, targets: ["sc:open"], transport: "webrtc" })).cast;
    await new Promise((resolve) => setImmediate(resolve));
    // until the console's video is connected its pictures still reach the screen
    expect(service.list(operator)[0]!.links).toEqual({ "sc:open": "webrtc" });
    expect(() => service.onScreenshareVideo(shared.id, { ...operator, username: "eve" }, Buffer.from("x"))).toThrow(/somebody else/);
    service.onScreenshareVideo(shared.id, operator, Buffer.from("piece"));
    expect(share.push).toHaveBeenCalledWith(Buffer.from("piece"));
    // pieces that were posted are not video yet: until packets come out of the encoder the pictures keep going
    expect(service.list(operator)[0]!.links).toEqual({ "sc:open": "webrtc" });
    flowing = true;
    expect(service.list(operator)[0]!.links).toEqual({ "sc:open": "video" });
    expect(() => service.onScreenshareVideo("nope", operator, Buffer.from("x"))).toThrow(/No such/);
    await service.stop(shared.id);
    expect(share.close).toHaveBeenCalled();
  });

  it("draws the way from where a screen hangs, and says why a screen that is not marked got none", async () => {
    const { service, openScreen, draw } = setup();
    const target = map.places.find((place) => place.levelId === "G" && place.id !== "G:sortie-1" && place.kind !== "lift")!;
    const answer = await service.navigate(operator, { destination: target.name, targets: ["sc:open", "sc:untied"] });
    expect(answer.opened).toBe(1);
    expect(openScreen).toHaveBeenCalledWith("sc:open", expect.objectContaining({ kind: "navigation", tab: `To ${target.name}`.slice(0, 40), header: expect.objectContaining({ location: expect.stringContaining(map.places.find((p) => p.id === "G:sortie-1")!.name) }) }), "ana");
    expect(draw).toHaveBeenCalled();
    expect(answer.refused.map((r) => r.deviceId)).toEqual(["sc:untied"]);
  });
});
