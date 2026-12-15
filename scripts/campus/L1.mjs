// Level 1 (sheet 5-2). Plan points: upright, 1 pt = 1/72 in on the sheet, 28.3465 pt per metre at 1:100, y down.
// `area` is the surface written on the plan for the room (m2). It is only used to check the polygons.
// `poly` was read off the vector drawing of the plan (partitions, façade) and its surface is within a few percent of the plan label.
export const level = { id: "L1", name: "1er étage", order: 1, sheet: "5-2" };

// Walkable backbone: the evacuation route the architect drew on the plan, which follows the circulation.
export const paths = {
  main: [[706, 743], [896, 1148], [906, 1170], [1021, 1415], [1033, 1431], [1310, 1636], [1433, 1584], [1450, 1576], [1597, 1507]],
  south: [[1597, 1507], [1674, 1507], [1754, 1507], [1910, 1310]],
  eastCore: [[1674, 1507], [1674, 1359], [1789, 1214], [1830, 1175], [1880, 1120], [1925, 1060], [1935, 1010], [1900, 960]],
  north: [[778, 540], [740, 600], [706, 700], [706, 743]],
  northEast: [[778, 540], [895, 789]],
  lobbyWest: [[906, 1170], [945, 1188], [1000, 1165], [1040, 1130], [1070, 1105], [1060, 1015]],
  passage: [[1070, 1105], [1092, 1207], [1120, 1262], [1128, 1318]],
};

const R = (id, name, area, poly, door, extra = {}) => ({ id, name, area, poly, door, ...extra });
export const rooms = [
  R("labo", "Grand labo", 77.5, [[480, 378], [734, 380], [796, 518], [800, 540], [753, 536], [650, 584], [614, 600], [498, 655], [457, 586]], [770, 545], { aliases: ["labo"] }),
  R("serveur", "Local serveur", 10.53, [[734, 380], [848, 378], [838, 470], [800, 520], [796, 518]], [815, 500], { aliases: ["serveur"], doorKind: "manual", via: "labo", kind: "technical" }),
  R("mezz-cta", "Mezzanine CTA", 53.93, [[482, 199], [857, 234], [848, 377], [471, 364]], [700, 372], { aliases: ["mezzanine"], doorKind: "manual", via: "labo", kind: "technical", unchecked: true }),
  R("ped-1-3", "Pédagogie 1.3", 56.85, [[537, 752], [690, 746], [722, 840], [747, 894], [794, 993], [806, 1019], [788, 1027], [809, 1072], [715, 1124]], [735, 867], { aliases: ["salle 1.3", "1.3"] }),
  R("ped-1-4", "Pédagogie 1.4", 35.64, [[716, 1124], [811, 1074], [822, 1097], [834, 1122], [899, 1260], [928, 1280], [819, 1332]], [822, 1097], { aliases: ["salle 1.4", "1.4"] }),
  R("bur-1-5", "Bureau 1.5", 15.7, [[819, 1332], [928, 1280], [961, 1348], [974, 1372], [902, 1408], [854, 1410]], [967, 1360], { aliases: ["bureau 1.5", "1.5"] }),
  R("ped-1-6a", "Pédagogie 1.6 ouest", 60.61, [[854, 1410], [902, 1408], [974, 1372], [990, 1405], [1004, 1432], [1056, 1548], [1066, 1574], [1125, 1695], [1146, 1740], [1002, 1745]], [1060, 1561], { aliases: ["salle 1.6 ouest", "1.6 ouest"] }),
  R("ped-1-6b", "Pédagogie 1.6 centre", 93.27, [[1022, 1362], [1117, 1312], [1157, 1292], [1286, 1236], [1332, 1345], [1423, 1543], [1413, 1553], [1337, 1587], [1238, 1555], [1045, 1414], [1033, 1385]], [1124, 1316], { aliases: ["salle 1.6 centre", "1.6 centre"], doorKind: "open" }),
  R("convivialite", "Espace convivialité", 59.2, [[1062, 1558], [1238, 1558], [1338, 1590], [1412, 1553], [1450, 1597], [1146, 1740]], [1150, 1560], { aliases: ["convivialite", "espace de convivialité"], doorKind: "open" }),
  R("bur-1-2", "Bureau 1.2", 33.67, [[910, 742], [1075, 745], [1098, 895], [986, 937], [980, 897]], [936, 800], { aliases: ["bureau 1.2", "1.2"] }),
  R("bur-1-12", "Bureau 1.12", 18.66, [[1057, 1068], [1197, 1040], [1228, 1120], [1109, 1177], [1090, 1144], [1068, 1100]], [1075, 1118], { aliases: ["bureau 1.12", "1.12"] }),
  R("ped-1-11", "Pédagogie 1.11", 19.62, [[1108, 1178], [1228, 1120], [1286, 1236], [1157, 1292], [1147, 1262], [1120, 1207]], [1113, 1193], { aliases: ["salle 1.11", "1.11"] }),
  R("ped-1-7", "Pédagogie 1.7", 89.22, [[1333, 1343], [1578, 1220], [1605, 1186], [1663, 1184], [1717, 1227], [1702, 1282], [1688, 1300], [1619, 1387], [1628, 1450], [1487, 1516], [1426, 1544]], [1625, 1420], { aliases: ["salle 1.7", "1.7"] }),
  R("ped-1-8", "Pédagogie 1.8", 47.18, [[1806, 925], [1917, 1011], [1776, 1199], [1719, 1228], [1663, 1184], [1648, 1135]], [1790, 1205], { aliases: ["salle 1.8", "1.8"] }),
  R("agrement", "Espace agrément 1.10", 14.94, [[1622, 1392], [1696, 1398], [1696, 1500], [1600, 1500], [1628, 1452]], [1660, 1500], { aliases: ["agrement", "espace agrement"], doorKind: "open" }),
  R("bur-1-9", "Bureaux 1.9", 40.33, [[1884, 1386], [1940, 1340], [2000, 1300], [1962, 1468], [1883, 1604], [1826, 1618], [1779, 1518], [1798, 1495], [1829, 1455]], [1800, 1500], { aliases: ["bureaux 1.9", "1.9"] }),
  R("bur-1-10", "Bureaux 1.10", 14.06, [[1735, 1530], [1779, 1518], [1826, 1618], [1740, 1640], [1700, 1600]], [1740, 1520], { aliases: ["bureaux 1.10"] }),
  R("local-cta", "Local CTA 1er étage", 94.83, [[2040, 1000], [2220, 990], [2240, 1210], [2040, 1250]], [2040, 1130], { aliases: ["cta"], doorKind: "manual", kind: "technical", approximate: true, unchecked: true }),
  R("wc-ouest", "Sanitaires 1er étage ouest", null, [[950, 1207], [1045, 1162], [1117, 1308], [1020, 1357]], [963, 1250], { aliases: ["wc ouest 1er"], doorKind: "open", kind: "toilets" }),
  R("wc-est", "Sanitaires 1er étage est", null, [[1735, 1330], [1790, 1210], [1925, 1262], [1875, 1440], [1790, 1445]], [1745, 1355], { aliases: ["wc est 1er"], doorKind: "open", kind: "toilets", approximate: true }),
  R("wc-nord", "Sanitaires 1er étage nord", null, [[715, 660], [800, 640], [815, 790], [730, 805]], [812, 720], { aliases: ["wc nord 1er"], doorKind: "open", kind: "toilets", approximate: true }),
];
// Places that are an open area and not a closed room: they have no door, the visit point is on the circulation.
export const spots = [
  { id: "lift-ouest", name: "Ascenseurs ouest (1er étage)", kind: "lift", at: [1060, 1015], poly: [[1010, 1010], [1100, 990], [1110, 1110], [1030, 1120]], aliases: ["ascenseur ouest"] },
  { id: "lift-est", name: "Ascenseurs est (1er étage)", kind: "lift", at: [1900, 960], poly: [[1840, 900], [1960, 930], [1950, 1010], [1850, 1000]], aliases: ["ascenseur est"] },
  { id: "esc-e", name: "Escalier E (1er étage)", kind: "stairs", at: [706, 700], poly: [[640, 570], [770, 540], [790, 650], [680, 700]] },
  { id: "esc-ab", name: "Escaliers A et B (1er étage)", kind: "stairs", at: [940, 1160], poly: [[900, 880], [1000, 905], [1010, 1130], [900, 1140]] },
  { id: "esc-cd", name: "Escaliers C et D (1er étage)", kind: "stairs", at: [1925, 1060], poly: [[1950, 1000], [2060, 1000], [2000, 1180], [1930, 1190]] },
];
