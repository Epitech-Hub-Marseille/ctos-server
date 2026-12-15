// usage: node route.mjs -> prints the paths of the ground floor that keep to the middle of the free space; paste them in L1.mjs
// A* over the traced plan: cost grows as a wall gets near, so the route follows corridors by their middle and goes through doors.
import { g } from "../unifi.mjs";
const { clearanceAt } = g;

// Where the backbone must pass: ends and junctions. The way between them is found.
const paths = {
  stem: [[1681, 1790], [1620, 1700], [1600, 1520]],
  west: [[1600, 1520], [1470, 1300], [1405, 1140], [1330, 1090]],
  south: [[1330, 1090], [1250, 1190], [1120, 1230], [1060, 1215]],
  hall: [[1060, 1215], [1000, 1130], [940, 1000], [900, 880], [1010, 760]],
  hallNorth: [[900, 880], [850, 740]],
  hallSouth: [[1250, 1190], [1012, 1283]],
  ring: [[1330, 1090], [1200, 1000], [1130, 880], [1010, 760]],
  lobbyNorth: [[1010, 760], [1010, 600]],
  east: [[1600, 1520], [1800, 1330], [2000, 1090], [2110, 990]],
  eastNorth: [[2110, 990], [2330, 840]],
};

const X0 = 500, Y0 = 100, W = 2000, H = 1900, STEP = 2;
const MIN = 7; // 0.25 m: closer to a wall than this the robot does not drive
const free = (x, y) => clearanceAt(x, y) >= MIN;
function snap(p) {
  if (free(...p)) return p;
  for (let r = 2; r < 60; r += 2) for (let a = 0; a < 16; a++) { const q = [p[0] + Math.cos((a * Math.PI) / 8) * r, p[1] + Math.sin((a * Math.PI) / 8) * r].map(Math.round); if (free(...q)) return q; }
  throw new Error("no free space near " + p);
}
function astar(from, to) {
  const key = (x, y) => (y - Y0) * W + (x - X0);
  const g = new Map([[key(...from), 0]]), prev = new Map(), open = [[0, from[0], from[1]]];
  const heap = { push(e) { open.push(e); let i = open.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (open[p][0] <= open[i][0]) break; [open[p], open[i]] = [open[i], open[p]]; i = p; } },
    pop() { const top = open[0], last = open.pop(); if (open.length) { open[0] = last; let i = 0; for (;;) { let m = i; const l = 2 * i + 1, r = l + 1; if (l < open.length && open[l][0] < open[m][0]) m = l; if (r < open.length && open[r][0] < open[m][0]) m = r; if (m === i) break; [open[m], open[i]] = [open[i], open[m]]; i = m; } } return top; } };
  while (open.length) {
    const [, x, y] = heap.pop();
    if (Math.hypot(x - to[0], y - to[1]) < STEP) { const out = [[x, y]]; let k = key(x, y); while (prev.has(k)) { const p = prev.get(k); out.push(p); k = key(...p); } return out.reverse(); }
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const nx = x + dx * STEP, ny = y + dy * STEP;
      const c = clearanceAt(nx, ny);
      if (c < MIN) continue;
      const near = Math.max(0, 30 - c);
      const cost = g.get(key(x, y)) + Math.hypot(dx, dy) * STEP * (1 + (near * near) / 40);
      const k = key(nx, ny);
      if (cost < (g.get(k) ?? Infinity)) { g.set(k, cost); prev.set(k, [x, y]); heap.push([cost + Math.hypot(nx - to[0], ny - to[1]), nx, ny]); }
    }
  }
  throw new Error(`no way from ${from} to ${to}`);
}
function simplify(points, eps) {
  if (points.length < 3) return points;
  const [a, b] = [points[0], points.at(-1)];
  let worst = 0, at = 0;
  points.forEach((p, i) => { const d = Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1); if (d > worst) { worst = d; at = i; } });
  return worst > eps ? [...simplify(points.slice(0, at + 1), eps).slice(0, -1), ...simplify(points.slice(at), eps)] : [a, b];
}
const exactEnds = (line, from, to) => [from, ...line.slice(1, -1), to];
const shared = new Map(); // a vertex that two paths share keeps being one vertex
const out = {};
for (const [name, via] of Object.entries(paths)) {
  const stops = via.map((p) => { const k = p.join(","); if (!shared.has(k)) shared.set(k, snap(p)); return shared.get(k); });
  // Each leg is simplified on its own, so that the stops, where paths meet, stay vertices.
  const flat = [stops[0].map(Math.round)];
  for (let i = 1; i < stops.length; i++) flat.push(...simplify(exactEnds(astar(stops[i - 1], stops[i]), stops[i - 1], stops[i]), 2).slice(1).map((p) => p.map(Math.round)));
  flat[flat.length - 1] = stops.at(-1).map(Math.round);
  out[name] = flat;
}
console.log("export const paths = {\n" + Object.entries(out).map(([n, p]) => `  ${n}: ${JSON.stringify(p).replace(/\],\[/g, "], [")},`).join("\n") + "\n};");
