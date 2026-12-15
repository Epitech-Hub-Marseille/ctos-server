// Level 1 (sheet 5-2). Plan points: upright, 1 pt = 1/72 in on the sheet, 28.3465 pt per metre at 1:100, y down.
// `area` is the surface written on the plan for the room (m2). It is only used to check the polygons.
// Rooms that the architect's trace of the walls (unifi.mjs) closes take their outline and their door from it: `seeds` are points inside them.
// The others (open areas split by partitions the trace does not have) keep the outline read off the PDF.
import { areaOf, doorOf, lifts, outline } from "./unifi.mjs";
export const level = { id: "L1", name: "1er étage", order: 1, sheet: "5-2" };

// Walkable backbone: found by tools/route.mjs between the ends and junctions of the evacuation route the architect drew, in the free space of the trace.
export const paths = {
  main: [[706,743], [746,831], [758,843], [766,873], [830,1007], [840,1043], [906,1170], [906,1180], [918,1194], [918,1230], [950,1262], [1006,1388], [1033,1431], [1033,1443], [1071,1487], [1071,1523], [1089,1563], [1103,1577], [1125,1593], [1253,1593], [1273,1603], [1310,1636], [1404,1594], [1438,1586], [1494,1554], [1508,1540], [1526,1540], [1597,1507]],
  south: [[1597,1507], [1674,1507]],
  south2: [[1674,1507], [1738,1505], [1770,1473], [1784,1471], [1908,1323], [1910,1310]],
  eastCore: [[1674,1507], [1678,1401], [1668,1387], [1668,1373], [1676,1357], [1810,1189], [1836,1165], [1848,1141], [1882,1105], [1944,1017], [1942,997], [1900,960]],
  northEast: [[778,540], [794,552], [804,572], [868,724], [882,738], [888,778], [895,789]],
  north: [[895,789], [881,781], [765,839], [755,839], [745,829], [706,743]],
  lobbyWest: [[906,1170], [906,1178], [918,1190], [936,1190], [1022,1154], [1052,1132], [1034,1060], [1060,1015]],
  passage: [[1060,1015], [1054,1037], [1036,1055], [1034,1077], [1054,1121], [1054,1135], [1094,1203], [1138,1307], [1138,1315], [1128,1318]],
};

const R = (id, name, area, poly, door, extra = {}) => ({ id, name, area, poly, door, ...extra });
/** A room closed in the trace: outline and door come from it. `area` is the surface printed on the plan. */
const T = (id, name, area, seeds, hint, extra = {}) => {
  const surface = areaOf(...seeds);
  if (area && Math.abs(surface - area) / area > 0.3) console.warn(`WARNING L1 ${id}: the trace closes ${surface.toFixed(1)} m2, the plan says ${area}`);
  const door = doorOf(seeds, hint);
  if (!door) console.warn(`WARNING L1 ${id}: no door in the trace, the one of the PDF is kept`);
  return R(id, name, area, outline(seeds), door ?? hint, { ...extra, exact: Boolean(door) });
};
export const rooms = [
  T("labo", "Grand labo", 77.5, [[602, 489]], [770, 545], { aliases: ["labo"] }),
  T("serveur", "Local serveur", 10.53, [[801, 426]], [815, 500], { aliases: ["serveur"], doorKind: "manual", via: "labo", kind: "technical" }),
  T("mezz-cta", "Mezzanine CTA", 53.93, [[668, 294]], [700, 372], { aliases: ["mezzanine"], doorKind: "manual", via: "labo", kind: "technical", unchecked: true }),
  T("ped-1-3", "Pédagogie 1.3", 56.85, [[689, 924]], [735, 867], { aliases: ["salle 1.3", "1.3"] }),
  T("ped-1-4", "Pédagogie 1.4", 35.64, [[813, 1203]], [822, 1097], { aliases: ["salle 1.4", "1.4"] }),
  T("bur-1-5", "Bureau 1.5", 15.7, [[895, 1354]], [967, 1360], { aliases: ["bureau 1.5", "1.5"] }),
  T("ped-1-6a", "Pédagogie 1.6 ouest", 60.61, [[1006, 1588]], [1060, 1561], { aliases: ["salle 1.6 ouest", "1.6 ouest"] }),
  T("ped-1-6b", "Pédagogie 1.6 centre", 93.27, [[1239, 1421]], [1124, 1316], { aliases: ["salle 1.6 centre", "1.6 centre"], doorKind: "open" }),
  // Two rooms side by side that the plan names 1.2 once: the trace has two walled halves.
  T("bur-1-2", "Bureau 1.2", 33.67, [[989, 768], [1038, 866]], [936, 800], { aliases: ["bureau 1.2", "1.2"] }),
  // The trace has no wall between 1.12 and 1.11, they are one room with two names.
  T("bur-1-12", "Bureau 1.12 et Pédagogie 1.11", 38.28, [[1175, 1155]], [1075, 1118], { aliases: ["bureau 1.12", "1.12", "salle 1.11", "pédagogie 1.11", "1.11"] }),
  T("ped-1-8", "Pédagogie 1.8", 47.18, [[1773, 1085]], [1790, 1205], { aliases: ["salle 1.8", "1.8"] }),
  T("bur-1-9", "Bureaux 1.9 et 1.10", 54.39, [[1868, 1500]], [1800, 1500], { aliases: ["bureaux 1.9", "1.9", "bureaux 1.10", "1.10"] }),
  T("local-cta", "Local CTA 1er étage", 94.83, [[2129, 1160]], [2040, 1130], { aliases: ["cta"], doorKind: "manual", kind: "technical" }),
  T("wc-nord", "Sanitaires 1er étage nord", null, [[811, 718], [754, 709], [788, 784]], [812, 720], { aliases: ["wc nord 1er"], doorKind: "open", kind: "toilets" }),
  // The open area of the south-east: the trace has no walls between these three, the partitions are read off the PDF.
  R("ped-1-7", "Pédagogie 1.7", 89.22, [[1333, 1343], [1578, 1220], [1605, 1186], [1663, 1184], [1717, 1227], [1702, 1282], [1688, 1300], [1619, 1387], [1628, 1450], [1487, 1516], [1426, 1544]], [1625, 1420], { aliases: ["salle 1.7", "1.7"] }),
  R("convivialite", "Espace convivialité", 59.2, [[1062, 1558], [1238, 1558], [1338, 1590], [1412, 1553], [1450, 1597], [1146, 1740]], [1150, 1560], { aliases: ["convivialite", "espace de convivialité"], doorKind: "open" }),
  R("agrement", "Espace agrément 1.10", 14.94, [[1622, 1392], [1696, 1398], [1696, 1500], [1600, 1500], [1628, 1452]], [1660, 1500], { aliases: ["agrement", "espace agrement"], doorKind: "open" }),
  R("wc-ouest", "Sanitaires 1er étage ouest", null, [[950, 1207], [1045, 1162], [1117, 1308], [1020, 1357]], [963, 1250], { aliases: ["wc ouest 1er"], doorKind: "open", kind: "toilets" }),
  R("wc-est", "Sanitaires 1er étage est", null, [[1735, 1330], [1790, 1210], [1925, 1262], [1875, 1440], [1790, 1445]], [1745, 1355], { aliases: ["wc est 1er"], doorKind: "open", kind: "toilets", approximate: true }),
];

/** The convex hull of the rectangles of the lifts of a bank: the lift shafts the architect traced. */
function hull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const build = (list) => { const h = []; for (const q of list) { while (h.length > 1 && cross(h.at(-2), h.at(-1), q) <= 0) h.pop(); h.push(q); } h.pop(); return h; };
  return [...build(p), ...build(p.reverse())].map(([x, y]) => [Math.round(x), Math.round(y)]);
}
const bank = (west) => hull(lifts.filter((poly) => (poly.reduce((s, q) => s + q[0], 0) / poly.length < 1500) === west).flat());

// Places that are an open area and not a closed room: they have no door, the visit point is on the circulation.
export const spots = [
  { id: "lift-ouest", name: "Ascenseurs ouest (1er étage)", kind: "lift", at: [1060, 1015], poly: bank(true), aliases: ["ascenseur ouest", "ascenseurs ouest"] },
  { id: "lift-est", name: "Ascenseurs est (1er étage)", kind: "lift", at: [1900, 960], poly: bank(false), aliases: ["ascenseur est", "ascenseurs est"] },
  { id: "esc-e", name: "Escalier E (1er étage)", kind: "stairs", at: [706, 700], poly: [[640, 570], [770, 540], [790, 650], [680, 700]] },
  { id: "esc-ab", name: "Escaliers A et B (1er étage)", kind: "stairs", at: [940, 1160], poly: outline([[903, 992]]) },
  { id: "esc-cd", name: "Escaliers C et D (1er étage)", kind: "stairs", at: [1925, 1060], poly: [[1950, 1000], [2060, 1000], [2000, 1180], [1930, 1190]] },
];
