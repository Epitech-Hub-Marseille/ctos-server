// Builds src/campus/marseille-adriana.json, the digital twin of the Marseille Adriana building.
// Run: node scripts/build-campus-map.mjs
//
// The geometry lives in scripts/campus/{G,L1,L2}.mjs, in plan points (1 pt = 1/72 in on the 1:100 sheet = 28.3465 pt per metre,
// upright, y down). It was read off the vector drawing of the architect's plans 5-1, 5-2 and 5-3 (partitions, façade, evacuation
// route, door clearances) and every room polygon was checked against the surface the plan writes in the room (see `area`).
// This script only turns it into the map of the contract: metres, y up, one frame per level.
import { readFileSync, writeFileSync } from "node:fs";
import { level as G, paths as gPaths, rooms as gRooms, spots as gSpots } from "./campus/G.mjs";
import { level as L1, paths as l1Paths, rooms as l1Rooms, spots as l1Spots } from "./campus/L1.mjs";
import { unifiWalls, g } from "./campus/unifi.mjs";
import { level as L2, paths as l2Paths, rooms as l2Rooms, spots as l2Spots } from "./campus/L2.mjs";

// Wall segments of the plans (partitions and walls) in plan points: a route must never cross one except through a door.
const WALLS = JSON.parse(readFileSync(new URL("./campus/walls.json", import.meta.url), "utf8"));
// Level 1 is checked against the walls the architect traced by hand, which are more complete than the lines of the PDF.
WALLS.L1 = unifiWalls;
WALLS.G = g.unifiWalls;
const PT_PER_M = 28.3465;
const PAD = 50;
const round = (value) => Math.round(value * 100) / 100;
const LEVELS = [
  { ...G, paths: gPaths, rooms: gRooms, spots: gSpots },
  { ...L1, paths: l1Paths, rooms: l1Rooms, spots: l1Spots },
  { ...L2, paths: l2Paths, rooms: l2Rooms, spots: l2Spots },
];

const nodes = [];
const edges = [];
const doors = [];
const places = [];
const boxes = {};

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function nearestOnSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return { point: [a[0] + t * dx, a[1] + t * dy], t };
}

function insidePolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The point of a polygon that is the farthest from its edges: a good place to stand in a room. */
function pole(poly) {
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  let best = { d: -1, p: poly[0] };
  for (let x = Math.min(...xs); x <= Math.max(...xs); x += 4) {
    for (let y = Math.min(...ys); y <= Math.max(...ys); y += 4) {
      if (!insidePolygon([x, y], poly)) continue;
      let d = Infinity;
      for (let i = 0; i < poly.length; i++) d = Math.min(d, distance([x, y], nearestOnSegment([x, y], poly[i], poly[(i + 1) % poly.length]).point));
      if (d > best.d) best = { d, p: [x, y] };
    }
  }
  return best.p;
}

function crossings(levelId, a, b) {
  const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  let hits = 0;
  for (const [x1, y1, x2, y2] of WALLS[levelId]) {
    if (Math.max(x1, x2) < Math.min(a[0], b[0]) || Math.min(x1, x2) > Math.max(a[0], b[0]) || Math.max(y1, y2) < Math.min(a[1], b[1]) || Math.min(y1, y2) > Math.max(a[1], b[1])) continue;
    const c = [x1, y1], d = [x2, y2];
    if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) hits++;
  }
  return hits;
}
const warnings = [];

for (const level of LEVELS) {
  const L = level.id;
  // Frame of the level: the box around everything on it, with some margin for the picture.
  const all = [
    ...level.rooms.flatMap((r) => r.poly), ...level.spots.flatMap((s) => s.poly), ...Object.values(level.paths).flat(),
    ...(L === "G" ? [[1840, 1870]] : []),
  ];
  const box = [
    Math.floor((Math.min(...all.map((p) => p[0])) - PAD) / 10) * 10, Math.floor((Math.min(...all.map((p) => p[1])) - PAD) / 10) * 10,
    Math.ceil((Math.max(...all.map((p) => p[0])) + PAD) / 10) * 10, Math.ceil((Math.max(...all.map((p) => p[1])) + PAD) / 10) * 10,
  ];
  boxes[L] = box;
  const metres = ([x, y]) => [round((x - box[0]) / PT_PER_M), round((box[3] - y) / PT_PER_M)];
  const levelNodes = new Map(); // "x,y" -> node id
  const addNode = (id, p) => { nodes.push({ id, levelId: L, x: metres(p)[0], y: metres(p)[1] }); levelNodes.set(`${p[0]},${p[1]}`, id); return id; };

  // The walkable backbone: one chain of nodes per path. Vertices that two paths share are one node.
  const chains = [];
  for (const [name, points] of Object.entries(level.paths)) {
    const chain = points.map((p, i) => ({ p, id: levelNodes.get(`${p[0]},${p[1]}`) ?? addNode(`${L}:${name}:${i}`, p) }));
    chains.push(chain);
  }
  function nearestBackbone(p) {
    let best = null;
    chains.forEach((chain, c) => {
      for (let i = 0; i < chain.length - 1; i++) {
        const near = nearestOnSegment(p, chain[i].p, chain[i + 1].p);
        const d = distance(p, near.point);
        if (!best || d < best.d) best = { d, c, i, ...near };
      }
    });
    return best;
  }
  /** A node on the backbone at the point of it that is the nearest to `p`; the segment is split there. */
  function onBackbone(p, id) {
    const best = nearestBackbone(p);
    const chain = chains[best.c];
    for (const end of [chain[best.i], chain[best.i + 1]]) if (distance(end.p, best.point) < 8) return end.id;
    const point = [Math.round(best.point[0]), Math.round(best.point[1])];
    const nodeId = levelNodes.get(`${point[0]},${point[1]}`) ?? addNode(id, point);
    chain.splice(best.i + 1, 0, { p: point, id: nodeId });
    return nodeId;
  }
  const doorFor = (id, name, p, kind, outsideId, insideId) => {
    doors.push({ id, name, levelId: L, x: metres(p)[0], y: metres(p)[1], kind, autonomous: false });
    edges.push({ a: insideId, b: outsideId, doorId: id });
  };

  const visits = new Map();
  for (const spot of level.spots) {
    const nodeId = onBackbone(spot.at ?? pole(spot.poly).map(Math.round), `${L}:${spot.id}`);
    visits.set(spot.id, nodeId);
    places.push({ id: `${L}:${spot.id}`, name: spot.name, aliases: spot.aliases ?? [], kind: spot.kind, levelId: L, nodeId, polygon: spot.poly.map(metres), approximate: true });
  }
  for (const room of level.rooms) {
    const visit = addNode(`${L}:${room.id}:in`, pole(room.poly).map(Math.round));
    visits.set(room.id, visit);
    places.push({ id: `${L}:${room.id}`, name: room.name, aliases: room.aliases ?? [], kind: room.kind ?? "room", levelId: L, nodeId: visit, areaM2: room.area ?? undefined, polygon: room.poly.map(metres), approximate: Boolean(room.approximate) });
  }
  const byPoint = new Map(nodes.filter((n) => n.levelId === L).map((n) => [n.id, n]));
  const planPoint = (nodeId) => { const n = byPoint.get(nodeId); return [Math.round(box[0] + n.x * PT_PER_M), Math.round(box[3] - n.y * PT_PER_M)]; };
  for (const room of level.rooms) {
    const kind = room.doorKind ?? "keycard";
    const roomVisit = visits.get(room.id);
    const roomAt = planPoint(roomVisit);
    // The doorway is drawn by eye on the plan. Look around it for the gap of the wall: the door and the visit point are moved
    // to where the two legs of the way in and out cross no wall.
    const outsideNode = room.via ? visits.get(room.via) : null;
    const outsideAt = outsideNode ? planPoint(outsideNode) : null;
    const pole0 = roomAt;
    let best = null;
    for (const edgeTolerance of room.exact ? [12, 30] : [6, 20, 80]) {
    if (best) break;
    const span = room.exact ? 9 : 75;
    for (let dx = -span; dx <= span; dx += 3) for (let dy = -span; dy <= span; dy += 3) {
      const door = [room.door[0] + dx, room.door[1] + dy];
      let nearEdge = Infinity;
      for (let i = 0; i < room.poly.length; i++) nearEdge = Math.min(nearEdge, distance(door, nearestOnSegment(door, room.poly[i], room.poly[(i + 1) % room.poly.length]).point));
      if (nearEdge > edgeTolerance) continue;
      const out = outsideAt ?? nearestBackbone(door).point;
      const inward = (t) => [door[0] + (pole0[0] - door[0]) * t, door[1] + (pole0[1] - door[1]) * t];
      for (const t of [0.35, 0.6, 1]) {
        const inside = inward(t);
        if (!insidePolygon(inside, room.poly)) continue;
        const cost = crossings(L, inside, door) * 100 + crossings(L, door, out) * 100 + distance(door, room.door) + (1 - t) * 20;
        if (!best || cost < best.cost) best = { cost, door: door.map(Math.round), inside: inside.map(Math.round) };
      }
    }
    }
    best ??= { door: room.door, inside: pole0 };
    // The visit point moves to the chosen spot inside the room; the node of the room already exists.
    const visitNode = nodes.find((n) => n.id === roomVisit);
    [visitNode.x, visitNode.y] = metres(best.inside);
    const outside = room.via ? outsideNode : onBackbone(best.door, `${L}:${room.id}:seuil`);
    doorFor(`${L}:${room.id}:door`, kind === "open" ? `Ouverture ${room.name}` : `Porte ${room.name}`, best.door, kind, outside, roomVisit);
  }

  // Consecutive nodes of a chain are joined.
  const seen = new Set();
  for (const chain of chains) for (let i = 0; i < chain.length - 1; i++) {
    const [a, b] = [chain[i].id, chain[i + 1].id];
    const key = [a, b].sort().join("|");
    if (a !== b && !seen.has(key)) { seen.add(key); edges.push({ a, b }); }
  }

  for (const e of edges) {
    const a = byPoint.get(e.a) ?? nodes.find((n) => n.id === e.a), b = byPoint.get(e.b) ?? nodes.find((n) => n.id === e.b);
    if (!a || !b || a.levelId !== L || b.levelId !== L || e.doorId) continue;
    const pa = [box[0] + a.x * PT_PER_M, box[3] - a.y * PT_PER_M], pb = [box[0] + b.x * PT_PER_M, box[3] - b.y * PT_PER_M];
    const hits = crossings(L, pa, pb);
    if (hits) warnings.push(`${L} ${e.a} -> ${e.b} crosses ${hits} wall line(s) at ${pa.map(Math.round)} -> ${pb.map(Math.round)}`);
  }
  for (const room of level.rooms) {
    const door = doors.find((d) => d.id === `${L}:${room.id}:door`);
    const edge = edges.find((e) => e.doorId === door.id);
    const at = (id) => { const n = nodes.find((x) => x.id === id); return [box[0] + n.x * PT_PER_M, box[3] - n.y * PT_PER_M]; };
    const dp = [box[0] + door.x * PT_PER_M, box[3] - door.y * PT_PER_M];
    const hits = crossings(L, at(edge.a), dp) + crossings(L, dp, at(edge.b));
    if (hits && !room.unchecked) warnings.push(`${L} door of ${room.id} crosses ${hits} wall line(s): door at ${dp.map(Math.round)}`);
  }

  if (L === "G") {
    // The way out, onto the street: the main entrance, a keycard door.
    const street = addNode("G:rue", [1840, 1870]);
    places.push({ id: "G:rue", name: "Devant l'entrée principale", aliases: ["rue", "dehors"], kind: "outdoor", levelId: L, nodeId: street, polygon: [[1800, 1870], [1920, 1900], [1900, 1950], [1790, 1920]].map(metres), approximate: true });
    doors.push({ id: "G:sortie-1", name: "Sortie 1 – entrée principale étudiants", levelId: L, x: metres([1822, 1822])[0], y: metres([1822, 1822])[1], kind: "keycard", autonomous: false });
    edges.push({ a: visits.get("sortie-1"), b: street, doorId: "G:sortie-1" });
  }
  level.visits = visits;
}

const lifts = [
  { id: "lift-ouest", name: "Ascenseurs ouest", stops: LEVELS.map((l) => ({ levelId: l.id, nodeId: l.visits.get("lift-ouest") })) },
  { id: "lift-est", name: "Ascenseurs est", stops: LEVELS.filter((l) => l.id !== "L2").map((l) => ({ levelId: l.id, nodeId: l.visits.get("lift-est") })) },
];

const gBox = boxes.G;
const dockAt = [950, 1000]; // assumed, in the Ionis hall: the charging station has to be placed on site (set_dock_pose)
const map = {
  id: "marseille-adriana",
  name: "Marseille Adriana",
  version: 2,
  verified: false,
  source: "Plans 5-1, 5-2 et 5-3, Tragin architectes, état futur, 1:100, 23/02/2023",
  levels: LEVELS.map(({ id, name, order }) => ({
    id, name, order, image: `/campus/${id.toLowerCase()}.png`,
    bounds: { minX: 0, minY: 0, maxX: round((boxes[id][2] - boxes[id][0]) / PT_PER_M), maxY: round((boxes[id][3] - boxes[id][1]) / PT_PER_M) },
  })),
  places, nodes, edges, doors, lifts,
  dock: { levelId: "G", x: round((dockAt[0] - gBox[0]) / PT_PER_M), y: round((gBox[3] - dockAt[1]) / PT_PER_M), headingDeg: 0, assumed: true },
};
writeFileSync(new URL("../src/campus/marseille-adriana.json", import.meta.url), JSON.stringify(map, null, 1) + "\n");
writeFileSync(new URL("./campus/picture-boxes.json", import.meta.url), JSON.stringify(boxes) + "\n");
for (const w of warnings) console.warn("WARNING", w);
console.log(`${places.length} places, ${nodes.length} nodes, ${edges.length} edges, ${doors.length} doors`, JSON.stringify(boxes));
