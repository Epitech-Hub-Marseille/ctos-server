import type { CampusMap, MapDoor, MapNode, MapPlace, Route, RouteStep } from "@ctos/contract";

/** Why the robot cannot go somewhere. The message names what to change. */
export class NoRouteError extends Error {}

interface Arc {
  to: string;
  cost: number;
  doorId?: string;
  liftId?: string;
}

/** A lift costs as much as 25 m of walking: it takes time and somebody's help. */
const LIFT_COST_M = 25;

export function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Whether the robot may go through a door without a person: an opening, or a keycard door marked for it. */
export function isPassable(door: MapDoor): boolean {
  return door.kind === "open" || (door.kind === "keycard" && door.autonomous);
}

export function findPlace(map: CampusMap, query: string): MapPlace | undefined {
  const wanted = normalise(query);
  if (!wanted) return undefined;
  const names = (place: MapPlace): string[] => [place.id, place.name, ...(place.aliases ?? [])].map(normalise);
  return map.places.find((place) => names(place).includes(wanted))
    ?? map.places.find((place) => names(place).some((name) => name.includes(wanted)));
}

export function normalise(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
}

/** The place a point lies in, the smallest one when outlines overlap. */
export function placeAt(map: CampusMap, levelId: string, x: number, y: number): MapPlace | undefined {
  return map.places
    .filter((place) => place.levelId === levelId && contains(place.polygon, x, y))
    .sort((a, b) => area(a) - area(b))[0];
}

function area(place: MapPlace): number {
  return place.areaM2 ?? Infinity;
}

function contains(polygon: Array<[number, number]>, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function nearestNode(map: CampusMap, levelId: string, x: number, y: number): MapNode | undefined {
  return map.nodes.filter((node) => node.levelId === levelId).sort((a, b) => distance(a, { x, y }) - distance(b, { x, y }))[0];
}

/**
 * The shortest way from one node to another, over open ways, autonomous doors and lifts. A closed way is not
 * used, and when only a closed way leads there the error names the doors that would have to be marked.
 */
export function planRoute(map: CampusMap, fromNodeId: string, toNodeId: string): Route {
  const nodes = new Map(map.nodes.map((node) => [node.id, node]));
  const doors = new Map(map.doors.map((door) => [door.id, door]));
  if (!nodes.has(fromNodeId) || !nodes.has(toNodeId)) throw new NoRouteError("The start or the goal is not on the map");

  const route = search(map, nodes, doors, fromNodeId, toNodeId, false);
  if (route) return route;
  const ignoringDoors = search(map, nodes, doors, fromNodeId, toNodeId, true);
  if (!ignoringDoors) throw new NoRouteError("There is no way there on the map");
  const blocking = ignoringDoors.steps.filter((step): step is Extract<RouteStep, { kind: "door" }> => step.kind === "door" && !step.autonomous);
  const names = blocking.map((step) => `${step.name} (${doors.get(step.doorId)?.kind === "manual" ? "manual door" : "keycard door, not marked autonomous"})`);
  throw new NoRouteError(`The way there goes through a door the robot may not pass by itself: ${names.join(", ")}`);
}

function search(
  map: CampusMap, nodes: Map<string, MapNode>, doors: Map<string, MapDoor>, from: string, to: string, ignoreDoorRules: boolean,
): Route | null {
  const arcs = new Map<string, Arc[]>();
  const add = (a: string, arc: Arc): void => void arcs.set(a, [...(arcs.get(a) ?? []), arc]);
  for (const edge of map.edges) {
    const a = nodes.get(edge.a)!;
    const b = nodes.get(edge.b)!;
    const door = edge.doorId ? doors.get(edge.doorId) : undefined;
    if (door && !ignoreDoorRules && !isPassable(door)) continue;
    const cost = door ? distance(a, door) + distance(door, b) : distance(a, b);
    add(edge.a, { to: edge.b, cost, doorId: edge.doorId });
    add(edge.b, { to: edge.a, cost, doorId: edge.doorId });
  }
  for (const lift of map.lifts) {
    for (const first of lift.stops) {
      for (const second of lift.stops) {
        if (first.nodeId !== second.nodeId) add(first.nodeId, { to: second.nodeId, cost: LIFT_COST_M, liftId: lift.id });
      }
    }
  }

  const best = new Map<string, number>([[from, 0]]);
  const previous = new Map<string, { node: string; arc: Arc }>();
  const open = new Set<string>([from]);
  while (open.size > 0) {
    const current = [...open].reduce((a, b) => (best.get(a)! <= best.get(b)! ? a : b));
    open.delete(current);
    if (current === to) break;
    for (const arc of arcs.get(current) ?? []) {
      const cost = best.get(current)! + arc.cost;
      if (cost < (best.get(arc.to) ?? Infinity)) {
        best.set(arc.to, cost);
        previous.set(arc.to, { node: current, arc });
        open.add(arc.to);
      }
    }
  }
  if (!best.has(to)) return null;

  const chain: Array<{ node: string; arc?: Arc }> = [{ node: to }];
  for (let at = to; at !== from;) {
    const step = previous.get(at)!;
    chain.unshift({ node: step.node, arc: step.arc });
    at = step.node;
  }
  return { fromNodeId: from, toNodeId: to, lengthM: Math.round(best.get(to)! * 10) / 10, steps: toSteps(map, nodes, doors, chain) };
}

/** Joins the legs on one level into driving steps, with a door step where a way goes through a door. */
function toSteps(
  map: CampusMap, nodes: Map<string, MapNode>, doors: Map<string, MapDoor>, chain: Array<{ node: string; arc?: Arc }>,
): RouteStep[] {
  const steps: RouteStep[] = [];
  let waypoints: Array<[number, number]> = [];
  let levelId = nodes.get(chain[0]!.node)!.levelId;
  const flush = (toNodeId: string): void => {
    if (waypoints.length > 1) steps.push({ kind: "drive", levelId, waypoints, toNodeId });
    waypoints = [];
  };
  const point = (node: MapNode): [number, number] => [node.x, node.y];
  waypoints.push(point(nodes.get(chain[0]!.node)!));
  for (let i = 0; i < chain.length - 1; i++) {
    const here = nodes.get(chain[i]!.node)!;
    const next = nodes.get(chain[i + 1]!.node)!;
    const arc = chain[i]!.arc!;
    if (arc.liftId) {
      flush(here.id);
      const lift = map.lifts.find((candidate) => candidate.id === arc.liftId)!;
      steps.push({ kind: "lift", liftId: lift.id, name: lift.name, fromLevelId: here.levelId, toLevelId: next.levelId, fromNodeId: here.id, toNodeId: next.id });
      levelId = next.levelId;
      waypoints = [point(next)];
      continue;
    }
    const door = arc.doorId ? doors.get(arc.doorId) : undefined;
    if (door) {
      waypoints.push([door.x, door.y]);
      flush(here.id);
      steps.push({ kind: "door", doorId: door.id, name: door.name, autonomous: door.kind === "keycard" && door.autonomous });
      waypoints = [[door.x, door.y]];
    }
    waypoints.push(point(next));
  }
  flush(chain[chain.length - 1]!.node);
  return steps;
}
