// The first floor as traced in the UniFi design tool. See trace.mjs and tools/unifi-import.mjs.
import { loadTrace } from "./trace.mjs";
export const l1 = loadTrace("unifi-l1.json", [300, 50, 2100, 1900]);
export const { unifiWalls, unifiDoors, lifts, roomAt, areaOf, outline, doorOf, doorNear, clearanceAt, sections, hullOfWalls } = l1;
