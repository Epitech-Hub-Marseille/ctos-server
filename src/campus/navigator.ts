import { randomUUID } from "node:crypto";
import type { CampusMap, CommandRequest, Door, DoorState, LocateRequest, MapPlace, Mission, MissionStatus, RobotPose, Route, RouteStep, SessionUser } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import type { FleetService } from "../fleet/fleet.js";
import { log } from "../log.js";
import type { CampusStore } from "./campusStore.js";
import { NoRouteError, distance, findPlace, nearestNode, placeAt, planRoute } from "./routePlanner.js";

export const FOLLOW_ROUTE = "follow_route";
export const SET_POSE = "set_pose";
export const SET_DOCK_POSE = "set_dock_pose";

/** A robot that is not at least this sure of its position does not drive on its own. */
export const MIN_CONFIDENCE = 0.3;
/** How far the robot may be from the graph for the mission to start from the nearest node. */
const MAX_DISTANCE_TO_GRAPH_M = 12;
/** The robot stops this far before a door it waits at. */
const DOOR_STANDOFF_M = 0.6;
const BASE_LEG_TIMEOUT_MS = 30_000;
const LEG_MS_PER_METRE = 15_000;
const DOOR_PASS_PAUSE_MS = 1500;
const MAX_FINISHED_MISSIONS = 20;

type Requester = Pick<SessionUser, "username" | "displayName" | "role">;
type Fleet = Pick<FleetService, "subscribe" | "submit" | "getDevice" | "capabilities" | "onDeviceReady" | "onConnectionChange">;

export interface NavigatorDoors {
  list(): Door[];
  override(doorId: string, state: DoorState, user: SessionUser): Promise<Door>;
}

interface Active {
  mission: Mission;
  user: SessionUser;
  /** The id the robot was given for the leg it drives, its telemetry answers with it. */
  legId?: string;
  timer?: NodeJS.Timeout;
  /** Doors this mission opened and has not locked again. */
  opened: string[];
  /** The door service as far as the requester's clearance reaches. */
  doors: NavigatorDoors;
}

/**
 * Keeps track of where the robots are and sends them places (decision 0025). It plans the route and breaks
 * it into legs the robot drives on its own, opens the autonomous doors on the way through the door service,
 * and waits for a person at lifts.
 */
export class Navigator {
  private readonly poses = new Map<string, RobotPose>();
  private readonly active = new Map<string, Active>();
  private readonly finished: Mission[] = [];
  private readonly listeners = new Set<(mission: Mission) => void>();

  constructor(private readonly store: CampusStore, private readonly fleet: Fleet, private readonly doors: NavigatorDoors, private readonly now: () => number = Date.now) {
    fleet.subscribe((message) => {
      if (message.type === "telemetry") this.onTelemetry(message.sample.deviceId, message.sample.metrics);
    });
    fleet.onDeviceReady((deviceId) => this.sendDock(deviceId));
    fleet.onConnectionChange((deviceId, isConnected) => {
      if (!isConnected) void this.end(deviceId, "failed", "The robot lost its connection");
    });
  }

  onMission(listener: (mission: Mission) => void): void {
    this.listeners.add(listener);
  }

  poseOf(deviceId: string): RobotPose | undefined {
    return this.poses.get(deviceId);
  }

  allPoses(): RobotPose[] {
    return [...this.poses.values()];
  }

  missionOf(deviceId: string): Mission | undefined {
    return this.active.get(deviceId)?.mission ?? this.finished.find((mission) => mission.deviceId === deviceId);
  }

  missions(): Mission[] {
    return [...[...this.active.values()].map((entry) => entry.mission), ...this.finished];
  }

  /** Sends the robot the position of the charging station, parking then fixes its pose there. */
  sendDock(deviceId: string): void {
    const dock = this.store.get().dock;
    if (!dock || !this.accepts(deviceId, SET_DOCK_POSE)) return;
    this.send(deviceId, { action: SET_DOCK_POSE, params: { level: dock.levelId, x: dock.x, y: dock.y, headingDeg: dock.headingDeg } }, systemUser(), false, false);
  }

  /** The robot says it stands at a place or a position. Throws HttpError. */
  async locate(deviceId: string, request: LocateRequest, user: Requester): Promise<RobotPose> {
    const map = this.store.get();
    let target: { levelId: string; x: number; y: number };
    if (request.place) {
      const place = this.requirePlace(request.place);
      const node = map.nodes.find((candidate) => candidate.id === place.nodeId)!;
      target = { levelId: node.levelId, x: node.x, y: node.y };
    } else if (request.levelId && request.x !== undefined && request.y !== undefined) {
      if (!map.levels.some((level) => level.id === request.levelId)) throw new HttpError(400, "invalid_command", `Unknown level "${request.levelId}"`);
      target = { levelId: request.levelId, x: request.x, y: request.y };
    } else {
      throw new HttpError(400, "invalid_command", "Say a place, or a level with x and y");
    }
    const headingDeg = request.headingDeg ?? this.poses.get(deviceId)?.headingDeg ?? 0;
    this.requireCapability(deviceId, SET_POSE);
    if (this.active.has(deviceId)) throw new HttpError(409, "invalid_command", "The robot is on a mission, cancel it first");
    this.send(deviceId, { action: SET_POSE, params: { level: target.levelId, x: round(target.x), y: round(target.y), headingDeg } }, user);
    return this.record(deviceId, { ...target, headingDeg, confidence: 1, source: "operator" });
  }

  /** Starts a mission to a place. Throws HttpError with the reason when it cannot start. */
  async goto(deviceId: string, query: string, user: SessionUser, doors: NavigatorDoors = this.doors): Promise<Mission> {
    const map = this.store.get();
    const place = this.requirePlace(query);
    this.requireCapability(deviceId, FOLLOW_ROUTE);
    if (this.active.has(deviceId)) throw new HttpError(409, "invalid_command", "The robot is already on a mission, cancel it first");
    const pose = this.poses.get(deviceId);
    if (!pose || pose.source === "unknown") throw new HttpError(409, "invalid_command", "The robot does not know where it is, say where it stands with locate, or put it on its station");
    if (pose.confidence < MIN_CONFIDENCE) throw new HttpError(409, "invalid_command", `The robot is only ${Math.round(pose.confidence * 100)} % sure of its position, say where it stands with locate`);
    const start = nearestNode(map, pose.levelId, pose.x, pose.y);
    if (!start || distance(start, pose) > MAX_DISTANCE_TO_GRAPH_M) throw new HttpError(409, "invalid_command", "The robot is too far from any mapped way, say where it stands with locate");
    let route: Route;
    try {
      route = planRoute(map, start.id, place.nodeId);
    } catch (error) {
      if (error instanceof NoRouteError) throw new HttpError(409, "invalid_command", error.message);
      throw error;
    }
    const startedAt = new Date(this.now()).toISOString();
    const mission: Mission = {
      id: randomUUID(), deviceId, placeId: place.id, placeName: place.name, status: "planning", requestedBy: user.displayName,
      startedAt, updatedAt: startedAt, route, stepIndex: 0,
    };
    const entry: Active = { mission, user, opened: [], doors };
    this.active.set(deviceId, entry);
    log("campus.goto", { actor: user.username, deviceId, placeId: place.id, lengthM: route.lengthM });
    this.publish(mission);
    void this.runStep(entry);
    return { ...mission };
  }

  /** A person says the robot has reached a level in a lift. */
  async confirmLift(deviceId: string, levelId: string, user: Requester): Promise<Mission> {
    const entry = this.active.get(deviceId);
    const step = entry && entry.mission.route?.steps[entry.mission.stepIndex ?? 0];
    if (!entry || step?.kind !== "lift") throw new HttpError(409, "invalid_command", "The robot is not waiting for a lift");
    if (levelId !== step.toLevelId) throw new HttpError(409, "invalid_command", `The robot should get out on ${levelId === step.fromLevelId ? "another level than the one it started from" : "the level " + step.toLevelId}`);
    const node = this.store.get().nodes.find((candidate) => candidate.id === step.toNodeId)!;
    this.send(deviceId, { action: SET_POSE, params: { level: node.levelId, x: round(node.x), y: round(node.y), headingDeg: this.poses.get(deviceId)?.headingDeg ?? 0 } }, user);
    this.record(deviceId, { levelId: node.levelId, x: node.x, y: node.y, headingDeg: this.poses.get(deviceId)?.headingDeg ?? 0, confidence: 1, source: "landmark" });
    log("campus.lift", { actor: user.username, deviceId, levelId });
    await this.advance(entry);
    return { ...entry.mission };
  }

  async cancel(deviceId: string, user: Requester): Promise<Mission | undefined> {
    const entry = this.active.get(deviceId);
    if (!entry) return undefined;
    this.send(deviceId, { action: "stop", params: {} }, user);
    log("campus.cancel", { actor: user.username, deviceId });
    await this.end(deviceId, "cancelled", `Cancelled by ${user.displayName}`);
    return this.missionOf(deviceId);
  }

  /** What the robot reports: its position, and how the leg it was given goes. */
  onTelemetry(deviceId: string, metrics: Record<string, number | string>): void {
    if (typeof metrics.poseLevel === "string" && Number.isFinite(Number(metrics.poseX)) && Number.isFinite(Number(metrics.poseY))) {
      this.record(deviceId, {
        levelId: metrics.poseLevel, x: Number(metrics.poseX), y: Number(metrics.poseY), headingDeg: Number(metrics.poseHeadingDeg ?? 0),
        confidence: Number(metrics.poseConfidence ?? 0), source: String(metrics.poseSource ?? "dead_reckoning") as RobotPose["source"],
      });
    } else if (this.poses.has(deviceId)) {
      this.poses.delete(deviceId);
    }
    const entry = this.active.get(deviceId);
    if (!entry || !entry.legId || metrics.routeId !== entry.legId) return;
    if (metrics.route === "arrived") void this.legDone(entry);
    else if (metrics.route === "failed" || metrics.route === "stopped") {
      void this.end(deviceId, "failed", String(metrics.routeNote ?? "The robot stopped on its way"));
    }
  }

  private async legDone(entry: Active): Promise<void> {
    entry.legId = undefined;
    clearTimeout(entry.timer);
    await this.lockOpened(entry);
    await this.advance(entry);
  }

  private async advance(entry: Active): Promise<void> {
    entry.mission.stepIndex = (entry.mission.stepIndex ?? 0) + 1;
    await this.runStep(entry);
  }

  private async runStep(entry: Active): Promise<void> {
    const { mission } = entry;
    const steps = mission.route!.steps;
    const index = mission.stepIndex ?? 0;
    const step = steps[index];
    if (!step) {
      await this.end(mission.deviceId, "arrived", `Arrived at ${mission.placeName}`);
      return;
    }
    try {
      if (step.kind === "drive") this.drive(entry, step, steps[index + 1]);
      else if (step.kind === "door") await this.openDoor(entry, step);
      else this.waitForLift(entry, step);
    } catch (error) {
      await this.end(mission.deviceId, "failed", error instanceof Error ? error.message : "The mission failed");
    }
  }

  private drive(entry: Active, step: Extract<RouteStep, { kind: "drive" }>, next: RouteStep | undefined): void {
    const { mission } = entry;
    const waypoints = step.waypoints.map(([x, y]) => [x, y] as [number, number]);
    // In front of a door the robot waits at a distance, then goes through once it is open.
    if (next?.kind === "door" && waypoints.length >= 2) {
      const [x1, y1] = waypoints[waypoints.length - 2]!;
      const [x2, y2] = waypoints[waypoints.length - 1]!;
      const length = Math.hypot(x2 - x1, y2 - y1);
      if (length > DOOR_STANDOFF_M * 2) waypoints[waypoints.length - 1] = [x2 - ((x2 - x1) / length) * DOOR_STANDOFF_M, y2 - ((y2 - y1) / length) * DOOR_STANDOFF_M];
    }
    entry.legId = `${mission.id}:${mission.stepIndex}`;
    const lengthM = waypoints.slice(1).reduce((sum, point, i) => sum + distance({ x: waypoints[i]![0], y: waypoints[i]![1] }, { x: point[0], y: point[1] }), 0);
    this.setStatus(mission, "driving", `Driving to ${next?.kind === "door" ? next.name : mission.placeName}`);
    this.send(mission.deviceId, {
      action: FOLLOW_ROUTE,
      params: { routeId: entry.legId, level: step.levelId, waypoints: waypoints.map(([x, y]) => `${round(x)},${round(y)}`).join(";") },
    }, entry.user);
    entry.timer = setTimeout(() => void this.end(mission.deviceId, "failed", "The robot took too long to drive there"), BASE_LEG_TIMEOUT_MS + lengthM * LEG_MS_PER_METRE);
  }

  private async openDoor(entry: Active, step: Extract<RouteStep, { kind: "door" }>): Promise<void> {
    const { mission } = entry;
    const mapDoor = this.store.get().doors.find((candidate) => candidate.id === step.doorId)!;
    if (mapDoor.kind === "keycard" && (!mapDoor.autonomous || !mapDoor.doorId)) throw new Error(`${step.name} is not marked as a door the robot may have opened`);
    if (mapDoor.kind === "manual") throw new Error(`${step.name} has to be opened by a person`);
    if (mapDoor.kind === "keycard" && mapDoor.doorId) {
      this.setStatus(mission, "opening_door", `Opening ${step.name}`);
      try {
        await entry.doors.override(mapDoor.doorId, "open", entry.user);
      } catch (error) {
        throw new Error(`${step.name} would not open: ${error instanceof Error ? error.message : "refused"}`);
      }
      entry.opened.push(mapDoor.doorId);
      await new Promise((resolve) => setTimeout(resolve, DOOR_PASS_PAUSE_MS));
    }
    await this.advance(entry);
  }

  private waitForLift(entry: Active, step: Extract<RouteStep, { kind: "lift" }>): void {
    const { mission } = entry;
    const levels = this.store.get().levels;
    const name = (id: string): string => levels.find((level) => level.id === id)?.name ?? id;
    this.setStatus(mission, "waiting_lift", `Waiting for help to take ${step.name} from ${name(step.fromLevelId)} to ${name(step.toLevelId)}`);
    this.send(mission.deviceId, { action: "speak", params: { text: `Je dois prendre l'ascenseur pour aller ${name(step.toLevelId)}. Pouvez-vous m'aider ?` } }, entry.user, true);
    entry.timer = setTimeout(() => void this.end(mission.deviceId, "failed", "Nobody helped the robot into the lift"), 10 * 60_000);
  }

  private async end(deviceId: string, status: MissionStatus, message: string): Promise<void> {
    const entry = this.active.get(deviceId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.active.delete(deviceId);
    await this.lockOpened(entry);
    if (status === "failed") this.send(deviceId, { action: "stop", params: {} }, entry.user, true);
    this.setStatus(entry.mission, status, message);
    this.finished.unshift({ ...entry.mission });
    this.finished.length = Math.min(this.finished.length, MAX_FINISHED_MISSIONS);
    log("campus.mission", { deviceId, placeId: entry.mission.placeId, status, message });
  }

  private async lockOpened(entry: Active): Promise<void> {
    for (const doorId of entry.opened.splice(0)) {
      try {
        await entry.doors.override(doorId, "locked", entry.user);
      } catch {
        log("campus.door_lock_failed", { doorId });
      }
    }
  }

  private setStatus(mission: Mission, status: MissionStatus, message: string): void {
    mission.status = status;
    mission.message = message;
    mission.updatedAt = new Date(this.now()).toISOString();
    this.publish(mission);
  }

  private publish(mission: Mission): void {
    for (const listener of this.listeners) listener({ ...mission });
  }

  private record(deviceId: string, pose: Omit<RobotPose, "deviceId" | "at" | "placeId">): RobotPose {
    const map = this.store.get();
    const full: RobotPose = { ...pose, deviceId, at: new Date(this.now()).toISOString(), placeId: placeAt(map, pose.levelId, pose.x, pose.y)?.id };
    this.poses.set(deviceId, full);
    return full;
  }

  private requirePlace(query: string): MapPlace {
    const place = findPlace(this.store.get(), query);
    if (!place) throw new HttpError(404, "not_found", `The map has no place called "${query}", places lists them`);
    return place;
  }

  private accepts(deviceId: string, action: string): boolean {
    return this.fleet.capabilities(deviceId)?.actions.some((spec) => spec.name === action) ?? false;
  }

  private requireCapability(deviceId: string, action: string): void {
    if (!this.fleet.getDevice(deviceId)) throw new HttpError(404, "not_found", `Unknown device "${deviceId}"`);
    if (!this.accepts(deviceId, action)) throw new HttpError(409, "invalid_command", "This device cannot navigate on a map");
  }

  private send(deviceId: string, request: CommandRequest, user: Requester, isQuiet = false, takesControl = true): void {
    try {
      this.fleet.submit(deviceId, request, user, undefined, takesControl);
    } catch (error) {
      if (!isQuiet) throw error;
    }
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function systemUser(): Requester {
  return { username: "ctos-map", displayName: "ctOS map", role: "operator" };
}

export type { CampusMap };
