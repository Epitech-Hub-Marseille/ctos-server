import type { CampusMap, Mission, RobotPose } from "@ctos/contract";

/** What the visual shell draws of the building: one level, its places and doors, the robots on it and the way one is taking. */
export interface Minimap {
  levelId: string;
  levels: { id: string; name: string }[];
  bounds: { maxX: number; maxY: number };
  places: { id: string; name: string; kind: string; polygon: [number, number][] }[];
  doors: { id: string; name: string; x: number; y: number; kind: string; autonomous: boolean }[];
  robots: { deviceId: string; name: string; x: number; y: number; headingDeg: number; confidence: number }[];
  route?: { toName: string; status: string; points: [number, number][] };
}

/**
 * The level shown is the one the AI asked for, else the one of the first robot that knows where it is, else the ground floor.
 * The AI sees the same data as text with `where` and `places`: this is the same thing drawn.
 */
export function minimapOf(
  map: CampusMap, poses: RobotPose[], missions: Mission[], nameOf: (deviceId: string) => string, asked?: string,
): Minimap {
  const known = poses.filter((pose) => pose.source !== "unknown");
  const levelId = [asked, known[0]?.levelId, "G"].find((id) => id && map.levels.some((level) => level.id === id))!;
  const level = map.levels.find((candidate) => candidate.id === levelId)!;
  const mission = missions.find((candidate) => ["driving", "opening_door", "waiting_lift"].includes(candidate.status));
  const points: [number, number][] = [];
  for (const step of mission?.route?.steps ?? []) if (step.kind === "drive" && step.levelId === levelId) points.push(...step.waypoints);
  return {
    levelId,
    levels: map.levels.map(({ id, name }) => ({ id, name })),
    bounds: { maxX: level.bounds.maxX, maxY: level.bounds.maxY },
    places: map.places.filter((place) => place.levelId === levelId).map(({ id, name, kind, polygon }) => ({ id, name, kind, polygon })),
    doors: map.doors.filter((door) => door.levelId === levelId).map(({ id, name, x, y, kind, autonomous }) => ({ id, name, x, y, kind, autonomous })),
    robots: known.filter((pose) => pose.levelId === levelId).map((pose) => ({ deviceId: pose.deviceId, name: nameOf(pose.deviceId), x: pose.x, y: pose.y, headingDeg: pose.headingDeg, confidence: pose.confidence })),
    route: mission && points.length > 1 ? { toName: mission.placeName, status: mission.status, points } : undefined,
  };
}
