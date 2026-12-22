import type { CampusMap, MapPlace, Route } from "@ctos/contract";
import { NoRouteError, findPlace, planRoute } from "./routePlanner.js";

/** A line on a screen. Points are shares of the width and the height of the drawing area, 0 to 1. */
export interface NoteStroke {
  color: string;
  width: number;
  points: Array<[number, number]>;
}

export interface NavigationNote {
  /** The tab: named after where the person is going. */
  tab: string;
  title: string;
  lines: string[];
  strokes: NoteStroke[];
}

const OUTLINE = "#4a5a66";
const ROUTE = "#35c7ff";
const HERE = "#ff3b47";
const GOAL = "#7dff9a";
/** A polygon is drawn at most this coarsely so a whole level stays within the strokes a screen may hold. */
const MAX_OUTLINES = 120;

/**
 * Plans the way from the place a screen stands in to a destination and draws it: the outlines of the places of that
 * level in grey, the route in blue, a red ring "You are here" and a green ring at the goal. The text says what the
 * picture cannot: lifts, doors and how far it is. A route that changes level is drawn on the level the person starts on.
 * Throws NoRouteError (the message names what to change) or an Error when the place is unknown.
 */
export function navigationNote(map: CampusMap, fromPlaceId: string, destination: string): NavigationNote {
  const from = map.places.find((place) => place.id === fromPlaceId);
  if (!from) throw new NoRouteError("This screen is not marked on the map: mark where it hangs first");
  const goal = findPlace(map, destination);
  if (!goal) throw new NoRouteError(`The map has no place called "${destination}"`);
  if (goal.id === from.id) throw new NoRouteError("The screen already is in that place");

  const route = planRoute(map, from.nodeId, goal.nodeId);
  const node = new Map(map.nodes.map((n) => [n.id, n]));
  const startNode = node.get(from.nodeId)!;
  const level = map.levels.find((candidate) => candidate.id === startNode.levelId) ?? map.levels[0]!;

  // One scale for both axes and the plan centred, so a corridor is as long as it is wide on the screen.
  const width = level.bounds.maxX - level.bounds.minX;
  const height = level.bounds.maxY - level.bounds.minY;
  const side = Math.max(width, height) || 1;
  const offsetX = (side - width) / 2;
  const offsetY = (side - height) / 2;
  const at = ([x, y]: [number, number]): [number, number] => [clamp((x - level.bounds.minX + offsetX) / side), clamp((y - level.bounds.minY + offsetY) / side)];

  const strokes: NoteStroke[] = map.places
    .filter((place) => place.levelId === level.id && place.polygon.length > 2)
    .slice(0, MAX_OUTLINES)
    .map((place) => ({ color: OUTLINE, width: 2, points: [...place.polygon, place.polygon[0]!].map(at) }));
  for (const step of route.steps) {
    if (step.kind === "drive" && step.levelId === level.id) strokes.push({ color: ROUTE, width: 7, points: step.waypoints.map(at) });
  }
  strokes.push(ring(at([startNode.x, startNode.y]), HERE), ring(at(endOfLevel(route, level.id, [startNode.x, startNode.y])), goal.levelId === level.id ? GOAL : ROUTE));

  return { tab: `To ${goal.name}`.slice(0, 40), title: goal.name.slice(0, 60), lines: describe(map, route, from, goal, level.name), strokes };
}

/**
 * Where the second ring goes: the end of the route on this level, which is the goal when it is on this level and the lift or
 * stairs that lead to it otherwise. The ring is green for a goal and blue for the way up or down.
 */
function endOfLevel(route: Route, levelId: string, start: [number, number]): [number, number] {
  const drives = route.steps.filter((step) => step.kind === "drive" && step.levelId === levelId);
  const last = drives.at(-1);
  return last && last.kind === "drive" ? last.waypoints.at(-1)! : start;
}

function describe(map: CampusMap, route: Route, from: MapPlace, goal: MapPlace, levelName: string): string[] {
  const levels = new Map(map.levels.map((level) => [level.id, level.name]));
  const lines = [`You are here: ${from.name} (${levelName})`, `Go to: ${goal.name} - about ${Math.round(route.lengthM)} m`];
  for (const step of route.steps) {
    if (step.kind === "door") lines.push(`Through the door "${step.name}"`);
    else if (step.kind === "lift") lines.push(`Take ${step.name} from ${levels.get(step.fromLevelId) ?? "here"} to ${levels.get(step.toLevelId) ?? "there"}`);
  }
  if (goal.levelId !== map.nodes.find((n) => n.id === from.nodeId)?.levelId) lines.push(`${goal.name} is on ${levels.get(goal.levelId) ?? "another level"}`);
  return lines.slice(0, 12).map((line) => line.slice(0, 120));
}

/** A small circle, to mark a point on the plan. */
function ring(centre: [number, number], color: string): NoteStroke {
  const points: Array<[number, number]> = [];
  for (let i = 0; i <= 24; i++) {
    const angle = (i / 24) * Math.PI * 2;
    points.push([clamp(centre[0] + Math.cos(angle) * 0.02), clamp(centre[1] + Math.sin(angle) * 0.02)]);
  }
  return { color, width: 5, points };
}

const clamp = (value: number): number => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
