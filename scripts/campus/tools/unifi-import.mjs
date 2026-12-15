// usage: node unifi-import.mjs <unifi-innerspace-floor_N-data.json> <l1|g>  -> writes ../unifi-<level>.json
// The floors were traced by hand over the plans in the UniFi design tool (walls, door leaves, lifts). That trace is more exact than what can
// be read off the PDF, so rooms, doors and lifts come from it. Numbers are moved to plan points (see trace.mjs).
// Each registration was found by laying the traced walls over the walls of the PDF of the sheet (mean offset below a metre).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LEVELS = {
  l1: { title: "Etage 1", scale: 1.0008, rotationDeg: 0, tx: 1686.5, ty: 1192.5 },
  g: { title: "RDC", scale: 0.9997, rotationDeg: 0.2, tx: 1685, ty: 1194.5 },
};
const [file, level] = process.argv.slice(2);
const reg = LEVELS[level];
if (!file || !reg) throw new Error("usage: node unifi-import.mjs <data.json> <l1|g>");
const data = JSON.parse(readFileSync(file, "utf8")).data;
const planId = data.plans.find((p) => p.title === reg.title).id;
const onPlan = data.shapes.filter((s) => s.planId === planId);
const c = Math.cos((reg.rotationDeg * Math.PI) / 180), n = Math.sin((reg.rotationDeg * Math.PI) / 180);
const pt = (p) => {
  const X = reg.scale * p.x, Y = -reg.scale * p.y;
  return [Math.round((X * c - Y * n + reg.tx) * 10) / 10, Math.round((X * n + Y * c + reg.ty) * 10) / 10];
};
const walls = onPlan.filter((s) => s.type === "wall").map((s) => ({ kind: s.variant, a: pt(s.position[0]), b: pt(s.position[1]) }));
const objects = onPlan.filter((s) => s.type === "attenuationObject" && ["elevator", "server_rack"].includes(s.variant)).map((s) => ({ kind: s.variant, poly: s.position.map(pt) }));
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), `../unifi-${level}.json`), JSON.stringify({ registration: reg, walls, objects }));
console.log(level, walls.length, "walls", objects.length, "objects");
