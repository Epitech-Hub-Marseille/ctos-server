// The first floor as traced in the UniFi design tool. See trace.mjs and tools/unifi-import.mjs.
import { loadTrace } from "./trace.mjs";
export const l1 = loadTrace("unifi-l1.json", [300, 50, 2100, 1900]);
export const { unifiWalls, unifiDoors, lifts, roomAt, areaOf, outline, doorOf, doorNear, clearanceAt, sections, hullOfWalls } = l1;

/** The ground floor, traced the same way (sheet 5-1). */
/** Doorways of the ground floor that the plan draws and the trace leaves open. */
export const G_MISSING_DOORS = [
  [838, 796, 881, 755], // stair E, in the partition towards the hall
];
export const g = loadTrace("unifi-g.json", [500, 100, 2000, 1900], G_MISSING_DOORS);
