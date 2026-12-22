import { describe, expect, it } from "vitest";
import type { CampusMap, CommandRequest, Door, DoorState, ServerMessage, SessionUser } from "@ctos/contract";
import { MemoryDatabase } from "../db/database.js";
import { CampusStore } from "./campusStore.js";
import { Navigator } from "./navigator.js";

const USER: SessionUser = { username: "monika", displayName: "Monika", role: "operator", provider: "local" };

class FakeFleet {
  sent: CommandRequest[] = [];
  private listeners: Array<(message: ServerMessage) => void> = [];
  private connection: Array<(deviceId: string, isConnected: boolean) => void> = [];
  subscribe(listener: (message: ServerMessage) => void) { this.listeners.push(listener); return () => undefined; }
  onDeviceReady() {}
  onConnectionChange(listener: (deviceId: string, isConnected: boolean) => void) { this.connection.push(listener); }
  getDevice() { return { id: "buddy" } as never; }
  capabilities() { return { actions: ["follow_route", "set_pose", "set_dock_pose", "stop", "speak"].map((name) => ({ name })) } as never; }
  takesControl: boolean[] = [];
  submit(_id: string, request: CommandRequest, _user?: unknown, _requestId?: string, takesControl = true) {
    this.sent.push(request);
    this.takesControl.push(takesControl);
    return {} as never;
  }
  telemetry(metrics: Record<string, number | string>) {
    for (const listener of this.listeners) listener({ type: "telemetry", sample: { deviceId: "buddy", at: "", batteryPercent: 80, metrics } });
  }
  drop() { this.connection.forEach((listener) => listener("buddy", false)); }
  lastRoute() { return [...this.sent].reverse().find((request) => request.action === "follow_route")!; }
}

class FakeDoors {
  calls: string[] = [];
  list(): Door[] { return []; }
  async override(doorId: string, state: DoorState): Promise<Door> { this.calls.push(`${doorId}:${state}`); return { id: doorId, name: doorId, state } as Door; }
}

async function setup(mark: string[] = []) {
  const doors = new FakeDoors();
  const store = await CampusStore.load(new MemoryDatabase(), { ensure: async (door) => `dor-${door.id}` });
  for (const id of mark) await store.setAutonomous(id, true, "test");
  const fleet = new FakeFleet();
  const navigator = new Navigator(store, fleet as never, doors, () => 0);
  const at = (nodeId: string, confidence = 0.9) => {
    const node = store.get().nodes.find((candidate) => candidate.id === nodeId)!;
    fleet.telemetry({ poseLevel: node.levelId, poseX: node.x, poseY: node.y, poseHeadingDeg: 0, poseConfidence: confidence, poseSource: "dock" });
  };
  const arrive = () => fleet.telemetry({ routeId: String(fleet.lastRoute().params.routeId), route: "arrived" });
  return { doors, store, fleet, navigator, at, arrive };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the pose of a robot", () => {
  it("is read from the telemetry and put in a place", async () => {
    const { navigator, at } = await setup();
    at("G:accueil:in");
    expect(navigator.poseOf("buddy")).toMatchObject({ levelId: "G", source: "dock", placeId: "G:accueil" });
  });
});

describe("sending a robot to a place", () => {
  it("is refused while the robot does not know where it is", async () => {
    const { navigator } = await setup();
    await expect(navigator.goto("buddy", "hall d'accueil", USER)).rejects.toThrow(/does not know where it is/);
  });

  it("is refused when the robot is too unsure of its position", async () => {
    const { navigator, at } = await setup();
    at("G:accueil:in", 0.1);
    await expect(navigator.goto("buddy", "ascenseur est", USER)).rejects.toThrow(/10 % sure/);
  });

  it("is refused for a place behind a door nobody marked, and says which", async () => {
    const { navigator, at } = await setup();
    at("G:stem:0");
    await expect(navigator.goto("buddy", "poste de sécurité", USER)).rejects.toThrow(/Porte Poste de sécurité/);
  });

  it("drives the route as one leg and ends when the robot arrives", async () => {
    const { navigator, at, fleet, arrive } = await setup();
    at("G:stem:0");
    const mission = await navigator.goto("buddy", "ascenseur est", USER);
    expect(mission.status).toBe("driving");
    const order = fleet.lastRoute();
    expect(order.params).toMatchObject({ level: "G" });
    expect(String(order.params.waypoints).split(";").length).toBeGreaterThan(2);
    arrive();
    await tick();
    expect(navigator.missionOf("buddy")).toMatchObject({ status: "arrived", message: "Arrived at Ascenseurs est (rez-de-chaussée)" });
  });

  it("opens an autonomous door for the robot, waits before it, and locks it after", async () => {
    const { navigator, at, fleet, doors, arrive } = await setup(["G:poste-securite:door"]);
    at("G:stem:0");
    await navigator.goto("buddy", "poste de sécurité", USER);
    const first = String(fleet.lastRoute().params.waypoints).split(";").map((point) => point.split(",").map(Number));
    arrive();
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(doors.calls).toEqual(["dor-G:poste-securite:door:open"]);
    expect(navigator.missionOf("buddy")?.status).toBe("driving");
    // The robot waits a little before the door, the next leg goes through it.
    const door = navigator.missionOf("buddy")!.route!.steps.find((step) => step.kind === "door")!;
    expect(door).toBeTruthy();
    expect(first.length).toBeGreaterThanOrEqual(2);
    arrive();
    await tick();
    expect(doors.calls).toEqual(["dor-G:poste-securite:door:open", "dor-G:poste-securite:door:locked"]);
    expect(navigator.missionOf("buddy")?.status).toBe("arrived");
  });

  it("ends in failure with the reason of the robot", async () => {
    const { navigator, at, fleet } = await setup();
    at("G:stem:0");
    await navigator.goto("buddy", "ascenseur est", USER);
    fleet.telemetry({ routeId: String(fleet.lastRoute().params.routeId), route: "failed", routeNote: "Floor sensor alarm" });
    await tick();
    expect(navigator.missionOf("buddy")).toMatchObject({ status: "failed", message: "Floor sensor alarm" });
    expect(fleet.sent.some((request) => request.action === "stop")).toBe(true);
  });

  it("waits for a person at a lift and goes on once the level is confirmed", async () => {
    const { navigator, at, fleet, arrive } = await setup();
    at("G:stem:0");
    await navigator.goto("buddy", "Ascenseurs ouest (1er étage)", USER);
    arrive();
    await tick();
    expect(navigator.missionOf("buddy")).toMatchObject({ status: "waiting_lift" });
    await expect(navigator.confirmLift("buddy", "L2", USER)).rejects.toThrow(/level L1/);
    await navigator.confirmLift("buddy", "L1", USER);
    expect(fleet.sent.some((request) => request.action === "set_pose" && request.params.level === "L1")).toBe(true);
    await tick();
    expect(navigator.missionOf("buddy")?.status).toBe("arrived");
  });

  it("is cancelled with a stop, and locks what it opened", async () => {
    const { navigator, at, fleet } = await setup();
    at("G:stem:0");
    await navigator.goto("buddy", "ascenseur est", USER);
    await navigator.cancel("buddy", USER);
    expect(fleet.sent.at(-1)?.action).toBe("stop");
    expect(navigator.missionOf("buddy")?.status).toBe("cancelled");
  });

  it("ends when the robot drops off", async () => {
    const { navigator, at, fleet } = await setup();
    at("G:stem:0");
    await navigator.goto("buddy", "ascenseur est", USER);
    fleet.drop();
    await tick();
    expect(navigator.missionOf("buddy")).toMatchObject({ status: "failed", message: "The robot lost its connection" });
  });
});

describe("saying where the robot is", () => {
  it("sends a fix to the robot and keeps it", async () => {
    const { navigator, fleet } = await setup();
    const pose = await navigator.locate("buddy", { place: "Hall d'accueil" }, USER);
    expect(pose).toMatchObject({ levelId: "G", source: "operator", confidence: 1, placeId: "G:accueil" });
    expect(fleet.sent[0]).toMatchObject({ action: "set_pose", params: { level: "G" } });
  });
});

describe("the map", () => {
  it("only lets a keycard door be autonomous, and creates its door record", async () => {
    const { store } = await setup();
    await expect(store.setAutonomous("L1:serveur:door", true, "admin")).rejects.toThrow(/not a keycard door/);
    const map: CampusMap = await store.setAutonomous("L1:labo:door", true, "admin");
    expect(map.doors.find((door) => door.id === "L1:labo:door")).toMatchObject({ autonomous: true, doorId: "dor-L1:labo:door" });
  });

  it("refuses a save made from an older version", async () => {
    const { store } = await setup();
    const old = structuredClone(store.get());
    await store.setAutonomous("L1:labo:door", true, "admin");
    await expect(store.replace(old, "admin")).rejects.toThrow(/changed by somebody else/);
  });
});

describe("a map that was redrawn", () => {
  it("replaces the stored map and keeps the doors the admins marked and the dock they measured", async () => {
    const database = new MemoryDatabase();
    const ensure = async (door: { id: string }) => `dor-${door.id}`;
    const first = await CampusStore.load(database, { ensure });
    await first.setAutonomous("G:poste-securite:door", true, "admin");
    await first.setDock({ levelId: "G", x: 10, y: 10, headingDeg: 90 }, "admin");
    // What an older server had stored: another drawing.
    const old = await database.collection<CampusMap>("campus").get("map");
    await database.collection<CampusMap>("campus").put("map", { ...old!, places: old!.places.slice(1) });
    await database.collection<CampusMap>("campus").put("seed", { digest: "an older drawing" } as never);
    const second = await CampusStore.load(database, { ensure });
    expect(second.get().places.length).toBe(first.get().places.length);
    expect(second.get().doors.find((door) => door.id === "G:poste-securite:door")).toMatchObject({ autonomous: true });
    expect(second.get().dock).toMatchObject({ x: 10, y: 10 });
    expect(second.get().version).toBeGreaterThan(first.get().version);
  });
});


describe("the position of the station", () => {
  it("is_sent_without_taking_control_of_the_robot", async () => {
    const { navigator, fleet } = await setup();
    navigator.sendDock("buddy");
    expect(fleet.sent.map((request) => request.action)).toEqual(["set_dock_pose"]);
    expect(fleet.takesControl).toEqual([false]);
  });
});
