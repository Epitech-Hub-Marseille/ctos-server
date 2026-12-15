import type { ActionSpec } from "@ctos/contract";

/** The map actions of a Buddy, as it reports them (the real ones are in ActionDefinitions of ctOS-Buddy). */
export const navigationActions: ActionSpec[] = [
  { name: "follow_route", label: "Follow a route", description: "Drive the points of a route on the map of the building", mode: "order",
    params: [
      { name: "routeId", type: "string", required: true, description: "Chosen by the server" },
      { name: "level", type: "string", required: true, description: "Level of the map" },
      { name: "waypoints", type: "string", required: true, description: "Points in metres, x,y separated by ;" },
    ] },
  { name: "set_pose", label: "Set position", description: "Say where the robot stands on the map", mode: "order",
    params: [
      { name: "level", type: "string", required: true, description: "Level of the map" },
      { name: "x", type: "number", required: true, description: "Metres", min: -2000, max: 2000 },
      { name: "y", type: "number", required: true, description: "Metres", min: -2000, max: 2000 },
      { name: "headingDeg", type: "number", required: true, description: "Degrees", min: -360, max: 360 },
    ] },
  { name: "set_dock_pose", label: "Set station position", description: "Where the charging station is on the map", mode: "order",
    params: [
      { name: "level", type: "string", required: true, description: "Level of the map" },
      { name: "x", type: "number", required: true, description: "Metres", min: -2000, max: 2000 },
      { name: "y", type: "number", required: true, description: "Metres", min: -2000, max: 2000 },
      { name: "headingDeg", type: "number", required: true, description: "Degrees", min: -360, max: 360 },
    ] },
  { name: "stop", label: "Stop", description: "Stop the wheels", mode: "direct", params: [] },
];

const SPEED_M_PER_S = 2;
const STEP_MS = 100;

/**
 * A simulated Buddy on the map: it keeps a pose, drives the points it is given at a steady speed and
 * reports like the robot does in its telemetry (decision 0025).
 */
export class SimulatedNavigation {
  private level = "";
  private x = 0;
  private y = 0;
  private heading = 0;
  private known = false;
  private route: { id: string; points: Array<[number, number]>; state: "driving" | "arrived" | "stopped" } | undefined;
  private timer: NodeJS.Timeout | undefined;

  /** Returns the failure of an order, or undefined when it worked. */
  handle(action: string, params: Record<string, string | number | boolean>): string | undefined {
    if (action === "set_pose") {
      Object.assign(this, { level: String(params.level), x: Number(params.x), y: Number(params.y), heading: Number(params.headingDeg), known: true });
      return undefined;
    }
    if (action === "set_dock_pose") return undefined;
    if (action === "stop") {
      this.cancel();
      return undefined;
    }
    if (action !== "follow_route") return `Unknown action ${action}`;
    if (!this.known) return "The robot does not know where it is well enough, say where it stands first";
    if (params.level !== this.level) return `The route is on level ${String(params.level)}, the robot is on ${this.level}`;
    const points = String(params.waypoints).split(";").map((pair) => pair.split(",").map(Number) as [number, number]);
    if (points.some((point) => point.length !== 2 || point.some((value) => !Number.isFinite(value)))) return "waypoints must be x,y separated by ;";
    this.cancel();
    this.route = { id: String(params.routeId), points, state: "driving" };
    this.timer = setInterval(() => this.step(), STEP_MS);
    return undefined;
  }

  readings(): Record<string, number | string> {
    const readings: Record<string, number | string> = { poseSource: this.known ? "dead_reckoning" : "unknown" };
    if (this.known) {
      Object.assign(readings, { poseLevel: this.level, poseX: Math.round(this.x * 100) / 100, poseY: Math.round(this.y * 100) / 100, poseHeadingDeg: Math.round(this.heading), poseConfidence: 0.9 });
    }
    if (this.route) Object.assign(readings, { route: this.route.state, routeId: this.route.id });
    else readings.route = "idle";
    return readings;
  }

  stop(): void {
    this.cancel();
  }

  private cancel(): void {
    clearInterval(this.timer);
    if (this.route?.state === "driving") this.route.state = "stopped";
  }

  private step(): void {
    const route = this.route;
    if (!route || route.state !== "driving") return;
    let budget = (SPEED_M_PER_S * STEP_MS) / 1000;
    while (budget > 0 && route.points.length > 0) {
      const [tx, ty] = route.points[0]!;
      const distance = Math.hypot(tx - this.x, ty - this.y);
      this.heading = (Math.atan2(ty - this.y, tx - this.x) * 180) / Math.PI;
      if (distance <= budget) {
        this.x = tx;
        this.y = ty;
        budget -= distance;
        route.points.shift();
      } else {
        this.x += ((tx - this.x) / distance) * budget;
        this.y += ((ty - this.y) / distance) * budget;
        budget = 0;
      }
    }
    if (route.points.length === 0) {
      route.state = "arrived";
      clearInterval(this.timer);
    }
  }
}
