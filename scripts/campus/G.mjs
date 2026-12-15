// Ground floor (sheet 5-1), drawn from the architect's trace of the floor in the UniFi design tool (see trace.mjs and unifi-g.json).
// Nothing is drawn by hand here: a room is a closed face of the trace, a block of toilets or a stair shaft is the hull of the traced walls
// inside a frame, the open floor (hall, lobby, galleries) is cut in sections around seeds, and the backbone is found by tools/route-g.mjs.
import { g } from "./unifi.mjs";
export const level = { id: "G", name: "Rez-de-chaussée", order: 0, sheet: "5-1" };

// Found by tools/route-g.mjs in the free space of the trace. Paste its output again after a change of the trace.
export const paths = {
  stem: [[1681,1790], [1653,1762], [1653,1736], [1620,1700], [1620,1632], [1614,1626], [1600,1594], [1600,1520]],
  west: [[1600,1520], [1570,1490], [1570,1470], [1518,1418], [1504,1390], [1502,1370], [1490,1342], [1482,1326], [1470,1314], [1470,1300], [1458,1288], [1458,1260], [1414,1164], [1404,1152], [1405,1140], [1401,1140], [1375,1110], [1343,1096], [1337,1090], [1330,1090]],
  south: [[1330,1090], [1294,1126], [1294,1140], [1250,1186], [1250,1190], [1246,1186], [1238,1190], [1228,1190], [1148,1228], [1120,1230], [1078,1224], [1060,1215]],
  hall: [[1060,1215], [1060,1185], [1052,1169], [1018,1135], [1010,1135], [1000,1130], [994,1120], [994,1070], [948,1024], [948,1016], [940,1000], [940,988], [936,984], [934,968], [934,940], [920,926], [900,880], [990,790], [1004,774], [1010,760]],
  hallNorth: [[900,880], [900,868], [896,864], [894,846], [862,814], [860,780], [850,768], [850,740]],
  hallSouth: [[1250,1190], [1246,1186], [1238,1190], [1228,1190], [1148,1228], [1122,1232], [1084,1252], [1078,1252], [1012,1283]],
  ring: [[1330,1090], [1266,1088], [1254,1076], [1232,1074], [1212,1054], [1200,1028], [1196,1018], [1196,1004], [1200,1000], [1194,1000], [1176,982], [1172,974], [1172,958], [1160,946], [1140,904], [1140,886], [1134,880], [1130,880], [1134,872], [1118,836], [1060,782], [1010,760]],
  lobbyNorth: [[1010,760], [1010,754], [1016,748], [1016,738], [1046,708], [1048,702], [1048,686], [1026,642], [1020,616], [1010,600]],
  east: [[1600,1520], [1766,1352], [1768,1344], [1786,1326], [1796,1326], [1800,1330], [1794,1324], [1794,1312], [1940,1130], [1972,1096], [1988,1096], [2000,1090], [2090,1000], [2110,990]],
  eastNorth: [[2110,990], [2116,990], [2122,996], [2132,996], [2148,1012], [2166,1024], [2188,1024], [2238,972], [2256,936], [2290,904], [2298,888], [2330,850], [2330,840]],
};

const { areaOf, doorNear, doorOf, hullOfWalls, lifts, outline, sections, unifiDoors } = g;
const R = (id, name, area, poly, door, extra = {}) => ({ id, name, area, poly, door, ...extra });
/** A room closed in the trace: outline and door come from it. */
const T = (id, name, area, seeds, hint, extra = {}) => {
  const surface = areaOf(...seeds);
  if (area && Math.abs(surface - area) / area > 0.3) console.warn(`WARNING G ${id}: the trace closes ${surface.toFixed(1)} m2, the plan says ${area}`);
  const door = doorOf(seeds, hint);
  return R(id, name, area, outline(seeds), door ?? hint, { ...extra, exact: Boolean(door) });
};
const frame = (...points) => hullOfWalls(points);
/** The two lifts of a bank, taken from what the trace calls elevators. */
const bank = (east) => {
  const cabins = lifts.filter((poly) => poly[0][1] > 800 && (poly[0][0] > 1700) === east);
  const p = cabins.flat().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => { const h = []; for (const q of list) { while (h.length > 1 && cross(h.at(-2), h.at(-1), q) <= 0) h.pop(); h.push(q); } h.pop(); return h; };
  return [...half(p), ...half([...p].reverse())].map(([x, y]) => [Math.round(x), Math.round(y)]);
};
/** An entrance: the traced doors of a stretch of facade, thickened outwards. */
const entrance = (inside, [dx, dy]) => {
  const leaves = unifiDoors.filter((d) => inside(d.at));
  const edge = leaves.flatMap((d) => [d.a, d.b]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return [...edge, ...[...edge].reverse().map(([x, y]) => [x + dx, y + dy])].map((p) => p.map(Math.round));
};

const liftsWest = bank(false), liftsEast = bank(true);
const escE = outline([[900, 700]]);
const escAB = frame([975, 870], [1110, 860], [1200, 1110], [1190, 1225], [1000, 1210]);
const escCD = outline([[2224, 1110], [2117, 1225], [2310, 984]]);
const wcOuest = frame([1135, 1190], [1450, 1190], [1450, 1415], [1135, 1415]);
const wcEst = frame([2250, 700], [2530, 700], [2530, 1000], [2250, 1000]);

const ctaDoor = [1010, 556];
export const rooms = [
  T("local-cta", "Local CTA rez-de-chaussée", 159.58, [[863, 443]], ctaDoor, { aliases: ["cta"], doorKind: "manual", kind: "technical" }),
  T("local-menage", "Local ménage", null, [[1803, 1409]], [1743, 1425], { aliases: ["menage"], doorKind: "manual", kind: "technical" }),
  T("local-ssi", "Local SSI", null, [[1780, 1483]], [1717, 1457], { aliases: ["ssi"], doorKind: "manual", kind: "technical" }),
  T("poste-securite", "Poste de sécurité", null, [[1812, 1533]], [1744, 1550], { aliases: ["securite", "poste securite"] }),
  R("wc-ouest", "Sanitaires du rez-de-chaussée", null, wcOuest, doorNear([1270, 1205], 70) ?? [1270, 1205], { aliases: ["wc", "toilettes", "sanitaires", "wc ouest"], doorKind: "open", kind: "toilets", exact: true }),
  R("wc-est", "Sanitaires du rez-de-chaussée est", null, wcEst, [2250, 960], { aliases: ["wc est"], doorKind: "open", kind: "toilets" }),
];

// The open floor, cut in sections. What the rooms and the cores take is taken out first.
const taken = [...rooms.map((r) => r.poly), escE, escAB, escCD, liftsWest, liftsEast];
const west = sections([940, 1000], {
  hall: [[940, 1000], [1000, 1130], [900, 900], [960, 850]],
  nord: [[1010, 760], [1010, 600], [1130, 880], [1140, 920]],
  ascenseurs: [[1330, 1090], [1250, 1040], [1200, 1000], [1294, 1140]],
  sud: [[1250, 1190], [1120, 1230], [1060, 1215], [1012, 1283]],
}, taken);
const lobby = sections([1620, 1500], {
  ouest: [[1470, 1300], [1520, 1400], [1405, 1140]],
  accueil: [[1620, 1560], [1650, 1650], [1620, 1700], [1700, 1700]],
  estSud: [[1750, 1360], [1850, 1260]],
}, taken);
const east = sections([2000, 1090], {
  galerie: [[2000, 1090], [2060, 1040]],
  ascenseurs: [[2110, 990], [2150, 1000]],
  wc: [[2300, 880], [2330, 840]],
}, taken);

const section = (id, name, poly, extra = {}) => ({ id, name, kind: "circulation", poly, ...extra });
export const spots = [
  { id: "lift-ouest", name: "Ascenseurs ouest (rez-de-chaussée)", kind: "lift", at: [1330, 1090], poly: liftsWest, aliases: ["ascenseur ouest", "ascenseurs ouest"] },
  { id: "lift-est", name: "Ascenseurs est (rez-de-chaussée)", kind: "lift", at: [2110, 990], poly: liftsEast, aliases: ["ascenseur est", "ascenseurs est"] },
  { id: "esc-e", name: "Escalier E (rez-de-chaussée)", kind: "stairs", at: [850, 740], poly: escE, aliases: ["escalier e"] },
  { id: "esc-a", name: "Escaliers A et B (rez-de-chaussée)", kind: "stairs", at: [1060, 1215], poly: escAB, aliases: ["escalier a", "escalier b", "escaliers a et b"] },
  { id: "esc-cd", name: "Escaliers C et D (rez-de-chaussée)", kind: "stairs", at: [2060, 1050], poly: escCD, aliases: ["escalier c", "escalier d", "escaliers c et d"] },
  { id: "sortie-1", name: "Entrée principale étudiants", kind: "entrance", at: [1681, 1790], poly: entrance(([x, y]) => y > 1700 && x > 1550, [14, 28]), aliases: ["entree principale", "sortie 1", "entree"] },
  { id: "sortie-3", name: "Sortie 3 côté Ionis", kind: "entrance", at: [1012, 1283], poly: entrance(([x, y]) => x < 1010 && y > 1200 && y < 1350, [-28, -8]), aliases: ["sortie 3"] },
  section("hall-ionis", "Hall Ionis", west.hall, { aliases: ["hall", "hall ionis", "accueil ionis"] }),
  section("couloir-nord", "Couloir nord (rez-de-chaussée)", west.nord, { aliases: ["couloir technique nord"] }),
  section("palier-lifts-ouest", "Palier des ascenseurs ouest (rez-de-chaussée)", west.ascenseurs, { aliases: ["palier ascenseurs ouest"] }),
  section("couloir-sortie-3", "Couloir de la sortie 3", west.sud, { aliases: ["couloir sortie 3"] }),
  section("galerie-ouest", "Galerie ouest (rez-de-chaussée)", lobby.ouest, { aliases: ["galerie ouest"] }),
  section("galerie-est-sud", "Galerie est sud (rez-de-chaussée)", lobby.estSud, { aliases: ["galerie est sud"] }),
  section("galerie-est", "Galerie est (rez-de-chaussée)", east.galerie, { aliases: ["galerie est"] }),
  section("palier-lifts-est", "Palier des ascenseurs est (rez-de-chaussée)", east.ascenseurs, { aliases: ["palier ascenseurs est"] }),
  section("couloir-wc-est", "Couloir des WC est (rez-de-chaussée)", east.wc, { aliases: ["couloir wc est"] }),
];
rooms.push(R("accueil", "Hall d'accueil", null, lobby.accueil, [1630, 1610], { aliases: ["accueil", "hall d accueil", "reception"], doorKind: "open", kind: "entrance" }));
