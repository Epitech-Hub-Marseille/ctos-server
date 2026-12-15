// Ground floor (sheet 5-1). The rooms, doors, lifts and stairs come from the architect's trace of the floor (see trace.mjs); `seeds` are points
// inside a room of the trace. What the trace does not close (the open lobby, the galleries) is cut in sections by distance to the seeds.
import { g } from "./unifi.mjs";
export const level = { id: "G", name: "Rez-de-chaussée", order: 0, sheet: "5-1" };

export const paths = {
  stem: [[1810, 1795], [1720, 1740], [1610, 1650], [1585, 1550], [1565, 1450]],
  west: [[1565, 1450], [1500, 1395], [1475, 1330], [1450, 1250], [1425, 1200], [1390, 1160], [1340, 1145], [1300, 1100], [1300, 1060]],
  east: [[1565, 1450], [1600, 1410], [1650, 1385], [1740, 1335], [1790, 1300], [1840, 1255], [1885, 1200], [1925, 1150], [2030, 1100], [2085, 1050], [2125, 1000], [2110, 955]],
  hall: [[1300, 1100], [1250, 1155], [1180, 1195], [1095, 1215], [1040, 1180], [1000, 1100], [950, 1000]],
  hallSouth: [[1095, 1215], [1040, 1250], [985, 1290]],
  hallNorth: [[950, 1000], [930, 880], [880, 805], [857, 775]],
  stairE: [[857, 775], [900, 720]],
  // North of the lifts, along the east wall of the stair E: to the technical room under the roof
  lobbyNorth: [[1300, 1060], [1215, 1060], [1195, 1000], [1180, 950], [1180, 900], [1135, 885], [1118, 850], [1105, 815], [1090, 780], [1072, 750], [1052, 700], [1029, 650], [1015, 600], [1006, 575]],
};

const R = (id, name, area, poly, door, extra = {}) => ({ id, name, area, poly, door, ...extra });
const { areaOf, doorNear, doorOf, hullOfWalls, lifts, outline, sections } = g;
/** A room closed in the trace: outline and door come from it. */
const T = (id, name, area, seeds, hint, extra = {}) => {
  const surface = areaOf(...seeds);
  if (area && Math.abs(surface - area) / area > 0.3) console.warn(`WARNING G ${id}: the trace closes ${surface.toFixed(1)} m2, the plan says ${area}`);
  const door = doorOf(seeds, hint);
  return R(id, name, area, outline(seeds), door ?? hint, { ...extra, exact: Boolean(door) });
};
/** A block of cabins or a core: the hull of the walls the trace has inside a rough frame. */
const block = (frame) => hullOfWalls(frame);
const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const bank = (west) => {
  const hull = (points) => {
    const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const half = (list) => { const h = []; for (const q of list) { while (h.length > 1 && cross(h.at(-2), h.at(-1), q) <= 0) h.pop(); h.push(q); } h.pop(); return h; };
    return [...half(p), ...half([...p].reverse())].map(([x, y]) => [Math.round(x), Math.round(y)]);
  };
  return hull(lifts.filter((poly) => poly[0][1] > 800).filter((poly) => (poly.reduce((sum, q) => sum + q[0], 0) / poly.length < 1700) === west).flat());
};

const escE = [[780, 666], [971, 571], [1020, 682], [985, 700], [877, 757], [797, 803]];
const wcOuest = block(box(1150, 1150, 1450, 1390));
const wcEst = block(box(2230, 700, 2530, 990));
const escCD = block(box(2110, 990, 2345, 1285));
const escAB = outline([[1053, 886], [1124, 998], [1106, 1054]]);

// Open areas cut in sections: the hall and its galleries, the lobby, the east core.
const cabins = [[[1760, 1388], [1845, 1388], [1845, 1450], [1740, 1455]], [[1752, 1460], [1845, 1455], [1850, 1520], [1745, 1520]], [[1750, 1525], [1850, 1522], [1880, 1580], [1760, 1590]]];
const west = sections([900, 900], {
  hall: [[800, 780], [900, 900], [1000, 1050], [1050, 1130]],
  paliers: [[1010, 600], [1040, 680]],
  nord: [[1130, 760], [1170, 830]],
  ascenseurs: [[1250, 900], [1330, 1000], [1400, 1100]],
}, [escAB, wcOuest, escE, bank(true)]);
const lobby = sections([1620, 1500], {
  ouest: [[1420, 1250], [1480, 1330]],
  accueil: [[1620, 1500], [1700, 1600], [1760, 1700]],
  estSud: [[1830, 1250], [1900, 1180]],
}, [...cabins, wcOuest, bank(true)]);
const east = sections([2050, 1000], {
  galerie: [[2050, 1000], [2150, 1050]],
  ascenseurs: [[2040, 1010], [2120, 1030]],
  wc: [[2280, 850], [2300, 920]],
}, [escCD, wcEst, bank(false)]);

export const rooms = [
  T("local-cta", "Local CTA rez-de-chaussée", 159.58, [[863, 443]], [1010, 556], { aliases: ["cta"], doorKind: "manual", kind: "technical" }),
  R("local-menage", "Local ménage", null, [[1760, 1388], [1845, 1388], [1845, 1450], [1740, 1455]], [1745, 1420], { aliases: ["menage"], doorKind: "manual", kind: "technical" }),
  R("local-ssi", "Local SSI", null, [[1752, 1460], [1845, 1455], [1850, 1520], [1745, 1520]], [1748, 1490], { aliases: ["ssi"], doorKind: "manual", kind: "technical" }),
  R("poste-securite", "Poste de sécurité", null, [[1750, 1525], [1850, 1522], [1880, 1580], [1760, 1590]], [1755, 1555], { aliases: ["securite", "poste securite"] }),
  R("accueil", "Hall d'accueil", null, lobby.accueil, [1650, 1600], { aliases: ["accueil", "hall d accueil", "reception"], doorKind: "open", kind: "entrance" }),
  R("wc-ouest", "Sanitaires du rez-de-chaussée", null, wcOuest, doorNear([1300, 1170], 90) ?? [1300, 1170], { aliases: ["wc", "toilettes", "sanitaires", "wc ouest"], doorKind: "open", kind: "toilets", exact: true }),
  R("wc-est", "Sanitaires du rez-de-chaussée est", null, wcEst, [2262, 997], { aliases: ["wc est"], doorKind: "open", kind: "toilets", exact: true }),
];

const section = (id, name, poly, extra = {}) => ({ id, name, kind: "circulation", poly, ...extra });
export const spots = [
  { id: "lift-ouest", name: "Ascenseurs ouest (rez-de-chaussée)", kind: "lift", at: [1300, 1060], poly: bank(true), aliases: ["ascenseur ouest", "ascenseurs ouest"] },
  { id: "lift-est", name: "Ascenseurs est (rez-de-chaussée)", kind: "lift", at: [2110, 955], poly: bank(false), aliases: ["ascenseur est", "ascenseurs est"] },
  { id: "esc-e", name: "Escalier E (rez-de-chaussée)", kind: "stairs", at: [900, 720], poly: escE },
  { id: "esc-a", name: "Escaliers A et B (rez-de-chaussée)", kind: "stairs", at: [1095, 1215], poly: escAB, aliases: ["escalier a", "escalier b", "escaliers a et b"] },
  { id: "esc-cd", name: "Escaliers C et D (rez-de-chaussée)", kind: "stairs", at: [2125, 1000], poly: escCD },
  { id: "sortie-1", name: "Entrée principale étudiants", kind: "entrance", at: [1810, 1795], poly: [[1780, 1790], [1880, 1830], [1860, 1870], [1760, 1850]], aliases: ["entree principale", "sortie 1", "entree"] },
  { id: "sortie-3", name: "Sortie 3 côté Ionis", kind: "entrance", at: [985, 1290], poly: [[950, 1270], [1010, 1280], [1000, 1320], [940, 1310]], aliases: ["sortie 3"] },
  section("hall-ionis", "Hall Ionis", west.hall, { aliases: ["hall", "hall ionis", "accueil ionis"], area: 315 }),
  section("palier-esc-e", "Palier de l'escalier E (rez-de-chaussée)", west.paliers),
  section("couloir-nord", "Couloir nord (rez-de-chaussée)", west.nord, { aliases: ["couloir technique nord"] }),
  section("palier-lifts-ouest", "Palier des ascenseurs ouest (rez-de-chaussée)", west.ascenseurs, { aliases: ["palier ascenseurs ouest"] }),
  section("galerie-ouest", "Galerie ouest (rez-de-chaussée)", lobby.ouest, { aliases: ["galerie ouest"] }),
  section("galerie-est-sud", "Galerie est sud (rez-de-chaussée)", lobby.estSud, { aliases: ["galerie est sud"] }),
  section("galerie-est", "Galerie est (rez-de-chaussée)", east.galerie, { aliases: ["galerie est"] }),
  section("palier-lifts-est", "Palier des ascenseurs est (rez-de-chaussée)", east.ascenseurs, { aliases: ["palier ascenseurs est"] }),
  section("couloir-wc-est", "Couloir des WC est (rez-de-chaussée)", east.wc, { aliases: ["couloir wc est"] }),
];
