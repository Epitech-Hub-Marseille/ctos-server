// usage: node unifi-import.mjs <unifi-innerspace-floor_1-data.json> -> writes ../unifi-l1.json
// The first floor was traced by hand over the plan in the UniFi design tool (walls, doors, lifts). That trace is more exact than what can
// be read off the PDF, so rooms, doors and lifts of level 1 come from it. Numbers are moved to plan points (see unifi.mjs).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// How the UniFi picture sits on the plan: found by laying the traced walls over the walls of the PDF (mean offset below a metre).
const REGISTRATION = { scale: 1.0008, tx: 1686.5, ty: 1192.5 };
const shapes = JSON.parse(readFileSync(process.argv[2], "utf8")).data.shapes;
const planId = shapes.filter((s) => s.type === "device").find((d) => d.title === "Dream Machine Pro").planId; // "Etage 1"
const onPlan = shapes.filter((s) => s.planId === planId);
const pt = (p) => [Math.round((REGISTRATION.scale * p.x + REGISTRATION.tx) * 10) / 10, Math.round((-REGISTRATION.scale * p.y + REGISTRATION.ty) * 10) / 10];
const walls = onPlan.filter((s) => s.type === "wall").map((s) => ({ kind: s.variant, a: pt(s.position[0]), b: pt(s.position[1]) }));
const objects = onPlan.filter((s) => s.type === "attenuationObject" && ["elevator", "server_rack"].includes(s.variant)).map((s) => ({ kind: s.variant, poly: s.position.map(pt) }));
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "../unifi-l1.json"), JSON.stringify({ registration: REGISTRATION, walls, objects }));
console.log(walls.length, "walls", objects.length, "objects");
