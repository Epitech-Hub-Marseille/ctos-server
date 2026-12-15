// Ground floor (sheet 5-1, turned upright). Same conventions as L1.mjs.
// The circulation follows the band of "circulations horizontales communes" hatched on the plan.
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
export const rooms = [
  R("hall-ionis", "Hall Ionis", 115.19, [[792, 806], [877, 757], [977, 711], [1034, 731], [1106, 880], [1000, 905], [1131, 1177], [1125, 1195], [1050, 1230], [997, 1314]], [1045, 1195], { aliases: ["hall", "hall ionis", "accueil ionis"], doorKind: "open", kind: "room" }),
  R("local-cta", "Local CTA rez-de-chaussée", 159.58, [[700, 240], [1064, 262], [1060, 546], [971, 571], [765, 660], [690, 420]], [1010, 556], { aliases: ["cta"], doorKind: "manual", kind: "technical", approximate: true }),
  R("accueil", "Hall d'accueil", null, [[1545, 1455], [1745, 1425], [1790, 1650], [1840, 1790], [1620, 1730], [1550, 1600]], [1650, 1600], { aliases: ["accueil", "hall d accueil", "reception"], doorKind: "open", kind: "entrance", approximate: true }),
  R("local-menage", "Local ménage", null, [[1760, 1388], [1845, 1388], [1845, 1450], [1740, 1455]], [1745, 1420], { aliases: ["menage"], doorKind: "manual", kind: "technical" }),
  R("local-ssi", "Local SSI", null, [[1752, 1460], [1845, 1455], [1850, 1520], [1745, 1520]], [1748, 1490], { aliases: ["ssi"], doorKind: "manual", kind: "technical" }),
  R("poste-securite", "Poste de sécurité", null, [[1750, 1525], [1850, 1522], [1880, 1580], [1760, 1590]], [1755, 1555], { aliases: ["securite", "poste securite"] }),
  R("wc-ouest", "Sanitaires du rez-de-chaussée", null, [[1158, 1247], [1383, 1160], [1432, 1330], [1300, 1395], [1230, 1395]], [1415, 1250], { aliases: ["wc", "toilettes", "sanitaires"], doorKind: "open", kind: "toilets", approximate: true }),
];
export const spots = [
  { id: "lift-ouest", name: "Ascenseurs ouest (rez-de-chaussée)", kind: "lift", at: [1300, 1060], poly: [[1170, 1040], [1400, 1040], [1420, 1150], [1200, 1150]], aliases: ["ascenseur ouest"] },
  { id: "lift-est", name: "Ascenseurs est (rez-de-chaussée)", kind: "lift", at: [2110, 955], poly: [[2050, 940], [2200, 960], [2190, 1040], [2060, 1030]], aliases: ["ascenseur est"] },
  { id: "esc-e", name: "Escalier E (rez-de-chaussée)", kind: "stairs", at: [900, 720], poly: [[780, 666], [971, 571], [1020, 682], [985, 700], [877, 757], [797, 803]] },
  { id: "esc-a", name: "Escalier A (rez-de-chaussée)", kind: "stairs", at: [1095, 1215], poly: [[1033, 1090], [1137, 1130], [1140, 1190], [1060, 1190]] },
  { id: "esc-cd", name: "Escaliers C et D (rez-de-chaussée)", kind: "stairs", at: [2125, 1000], poly: [[2150, 990], [2290, 1000], [2240, 1210], [2110, 1210]] },
  { id: "sortie-1", name: "Entrée principale étudiants", kind: "entrance", at: [1810, 1795], poly: [[1780, 1790], [1880, 1830], [1860, 1870], [1760, 1850]], aliases: ["entree principale", "sortie 1", "entree"] },
  { id: "sortie-3", name: "Sortie 3 côté Ionis", kind: "entrance", at: [985, 1290], poly: [[950, 1270], [1010, 1280], [1000, 1320], [940, 1310]], aliases: ["sortie 3"] },
];
