// The levels as traced in the UniFi design tool, in plan points. See tools/unifi-import.mjs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { contour } from "./contour.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** The trace of one level: its rooms (the parts of the plan the walls cut), doors, lifts, free space. `frame` is [x0, y0, width, height] in plan points. */
/** `missingDoors`: leaves [ax, ay, bx, by] that the plan shows and the trace lacks (a doorway left open); they close the room like a traced leaf. */
export function loadTrace(file, [X0, Y0, W, H], missingDoors = []) {
const traced = JSON.parse(readFileSync(join(here, file), "utf8"));
for (const [ax, ay, bx, by] of missingDoors) traced.walls.push({ kind: "door_wood", a: [ax, ay], b: [bx, by] });
const unifiWalls = traced.walls.filter((w) => !w.kind.startsWith("door")).map((w) => [w.a[0], w.a[1], w.b[0], w.b[1]]);
/** The doors: the line of the leaf, whose middle is where one walks through. */
const unifiDoors = traced.walls.filter((w) => w.kind.startsWith("door")).map((w) => ({ at: [(w.a[0] + w.b[0]) / 2, (w.a[1] + w.b[1]) / 2], a: w.a, b: w.b }));
const lifts = traced.objects.filter((o) => o.kind === "elevator").map((o) => o.poly);

// Closed rooms are the connected parts of the plan that no wall or door leaf cuts.
const wall = new Uint8Array(W * H);
for (const w of traced.walls) {
  const n = Math.ceil(Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * 2) + 1;
  for (let i = 0; i <= n; i++) {
    const x = Math.round(w.a[0] + ((w.b[0] - w.a[0]) * i) / n - X0), y = Math.round(w.a[1] + ((w.b[1] - w.a[1]) * i) / n - Y0);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (x + dx >= 0 && y + dy >= 0 && x + dx < W && y + dy < H) wall[(y + dy) * W + x + dx] = 1;
  }
}
const label = new Int32Array(W * H);
const size = [0];
for (let i = 0, n = 0; i < W * H; i++) {
  if (wall[i] || label[i]) continue;
  n++;
  let count = 0;
  const stack = [i];
  label[i] = n;
  while (stack.length) {
    const p = stack.pop();
    count++;
    const x = p % W;
    for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) if (q >= 0 && q < W * H && !wall[q] && !label[q]) { label[q] = n; stack.push(q); }
  }
  size.push(count);
}
/** The number of the room at a plan point; 0 on a wall. */
const roomAt = (x, y) => label[Math.round(y - Y0) * W + Math.round(x - X0)] ?? 0;
const areaOf = (...seeds) => [...new Set(seeds.map((s) => roomAt(...s)))].reduce((sum, k) => sum + size[k], 0) / 28.3465 ** 2;

/** The outline of the union of the rooms around the seeds, in plan points, with the straight stretches merged. */
function outline(seeds) {
  const keys = new Set(seeds.map((s) => roomAt(...s)));
  if (keys.has(0)) throw new Error(`a seed is on a wall: ${JSON.stringify(seeds)}`);
  return traceOutline((x, y) => x >= 0 && y >= 0 && x < W && y < H && keys.has(label[y * W + x]));
}

/** The outline, in plan points, of the pixels for which `inside` is true. */
const traceOutline = (inside) => contour(inside, [X0, Y0, W, H]);

/** The door leaf that is the nearest to `p`, to put the door of a room where the architect's trace has it. */
function doorNear(p, within = 120) {
  let best = null;
  for (const d of unifiDoors) {
    const dist = Math.hypot(d.at[0] - p[0], d.at[1] - p[1]);
    if (dist < within && (!best || dist < best.dist)) best = { dist, at: d.at.map(Math.round) };
  }
  return best?.at ?? null;
}

/** The door of the room around the seeds: the leaf of its walls that is the nearest to `hint`, or null when the trace has none for it. */
function doorOf(seeds, hint) {
  const keys = new Set(seeds.map((s) => roomAt(...s)));
  let best = null;
  for (const d of unifiDoors) {
    const dx = d.b[0] - d.a[0], dy = d.b[1] - d.a[1], len = Math.hypot(dx, dy) || 1;
    const sides = [1, -1].map((s) => roomAt(d.at[0] - (dy / len) * 6 * s, d.at[1] + (dx / len) * 6 * s));
    if (!sides.some((k) => keys.has(k))) continue;
    const dist = Math.hypot(d.at[0] - hint[0], d.at[1] - hint[1]);
    if (!best || dist < best.dist) best = { dist, at: d.at.map(Math.round) };
  }
  return best?.at ?? null;
}

// Free space for the robot: the plan without walls (door leaves do not count, a door is a way through), and the distance to the nearest wall.
const hard = new Uint8Array(W * H);
for (const w of traced.walls) {
  if (w.kind.startsWith("door")) continue;
  const n = Math.ceil(Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * 2) + 1;
  for (let i = 0; i <= n; i++) {
    const x = Math.round(w.a[0] + ((w.b[0] - w.a[0]) * i) / n - X0), y = Math.round(w.a[1] + ((w.b[1] - w.a[1]) * i) / n - Y0);
    if (x >= 0 && y >= 0 && x < W && y < H) hard[y * W + x] = 1;
  }
}
const away = new Float32Array(W * H).fill(1e6);
for (let i = 0; i < W * H; i++) if (hard[i]) away[i] = 0;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = y * W + x; let v = away[i];
  if (x > 0) v = Math.min(v, away[i - 1] + 1);
  if (y > 0) { v = Math.min(v, away[i - W] + 1); if (x > 0) v = Math.min(v, away[i - W - 1] + 1.41); if (x < W - 1) v = Math.min(v, away[i - W + 1] + 1.41); }
  away[i] = v;
}
for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
  const i = y * W + x; let v = away[i];
  if (x < W - 1) v = Math.min(v, away[i + 1] + 1);
  if (y < H - 1) { v = Math.min(v, away[i + W] + 1); if (x < W - 1) v = Math.min(v, away[i + W + 1] + 1.41); if (x > 0) v = Math.min(v, away[i + W - 1] + 1.41); }
  away[i] = v;
}
/** Distance in plan points from a point to the nearest wall (not counting door leaves). */
const clearanceAt = (x, y) => away[Math.round(y - Y0) * W + Math.round(x - X0)] ?? 0;

/** Cuts a room into sections: every pixel goes to the group of seeds that is the nearest. `without` are polygons taken out first. Gives the outline of each group. */
function sections(seed, groups, without = []) {
  const key = roomAt(...seed);
  const inPoly = (x, y, poly) => { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside; } return inside; };
  const owner = new Int8Array(W * H).fill(-1);
  const names = Object.keys(groups);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (label[y * W + x] !== key || without.some((poly) => inPoly(x + X0, y + Y0, poly))) continue;
    let best = Infinity;
    names.forEach((name, g) => { for (const [sx, sy] of groups[name]) { const d = (sx - x - X0) ** 2 + (sy - y - Y0) ** 2; if (d < best) { best = d; owner[y * W + x] = g; } } });
  }
  for (const [g, name] of names.entries()) if (!owner.includes(g)) throw new Error(`no part of the room is nearest to the section "${name}" of ${JSON.stringify(seed)}`);
  return Object.fromEntries(names.map((name, g) => [name, traceOutline((x, y) => x >= 0 && y >= 0 && x < W && y < H && owner[y * W + x] === g)]));
}

/** The outline of the polygon tracing the boundary of the walls in `walls` that sit inside `poly`: the hull of the ends of the walls of a block. */
function hullOfWalls(poly) {
  const inPoly = (p) => { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside; } return inside; };
  const pts = traced.walls.filter((w) => !w.kind.startsWith("door") && inPoly(w.a) && inPoly(w.b)).flatMap((w) => [w.a, w.b]);
  const sorted = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => { const h = []; for (const q of list) { while (h.length > 1 && cross(h.at(-2), h.at(-1), q) <= 0) h.pop(); h.push(q); } h.pop(); return h; };
  return [...half(sorted), ...half([...sorted].reverse())].map(([x, y]) => [Math.round(x), Math.round(y)]);
}

return { unifiWalls, unifiDoors, lifts, roomAt, areaOf, outline, doorOf, doorNear, clearanceAt, sections, hullOfWalls, X0, Y0, W, H };
}
