// Level 2 (sheet 5-3). Same conventions as L1.mjs. The plan has no evacuation route here, the walkable paths follow the free space between partitions.
export const level = { id: "L2", name: "2ème étage", order: 2, sheet: "5-3" };

export const paths = {
  north: [[575, 300], [560, 390], [540, 450], [525, 500]],
  west: [[525, 500], [515, 560], [532, 620], [560, 690], [590, 760], [610, 815]],
  east: [[560, 390], [600, 440], [660, 520], [705, 575], [722, 600], [722, 640], [740, 700]],
  south: [[740, 700], [770, 725], [785, 760], [800, 800], [815, 850], [840, 900], [900, 905], [940, 890]],
};

const R = (id, name, area, poly, door, extra = {}) => ({ id, name, area, poly, door, ...extra });
export const rooms = [
  R("ped-2-4", "Pédagogie 2.4", 37.12, [[310, 135], [520, 148], [590, 292], [520, 296], [443, 283], [361, 277], [303, 273]], [476, 289], { aliases: ["salle 2.4", "2.4"], via: "ped-2-3", doorKind: "open" }),
  R("ped-2-3", "Pédagogie 2.3", 41.58, [[303, 273], [361, 277], [443, 283], [510, 295], [534, 344], [552, 381], [560, 397], [540, 408], [517, 417], [496, 428], [443, 426], [356, 424], [288, 424]], [540, 356], { aliases: ["salle 2.3", "2.3"] }),
  R("esp-agrement-2", "Espace agrément 2.4", 46.35, [[286, 430], [356, 424], [443, 432], [496, 428], [520, 470], [532, 546], [488, 568], [458, 566], [380, 562], [345, 567], [328, 525], [283, 443]], [522, 480], { aliases: ["agrement 2", "espace agrement 2"], doorKind: "open" }),
  R("ped-2-2", "Pédagogie 2.2", 54.69, [[345, 567], [380, 560], [460, 566], [482, 567], [547, 695], [560, 720], [585, 775], [600, 797], [607, 822], [592, 832], [615, 885], [520, 930]], [553, 708], { aliases: ["salle 2.2", "2.2"] }),
  R("rgt", "Local RGT", 4.1, [[592, 832], [627, 832], [675, 857], [615, 885]], [606, 840], { aliases: ["rgt"], doorKind: "manual", kind: "technical", unchecked: true }),
  R("bur-2-1", "Bureau 2.1", 33.56, [[738, 612], [716, 568], [870, 580], [897, 645], [940, 727], [947, 740], [815, 790], [805, 750]], [722, 590], { aliases: ["bureau 2.1", "2.1"] }),
  R("wc-2", "Sanitaires 2ème étage", null, [[530, 547], [602, 487], [680, 617], [590, 670]], [690, 622], { aliases: ["wc 2eme"], doorKind: "open", kind: "toilets", approximate: true }),
];
export const spots = [
  { id: "lift-ouest", name: "Ascenseurs ouest (2ème étage)", kind: "lift", at: [930, 888], poly: [[870, 870], [985, 860], [990, 935], [880, 940]], aliases: ["ascenseur ouest"] },
  { id: "esc-b", name: "Palier de l'escalier B (2ème étage)", kind: "stairs", at: [722, 660], poly: [[700, 640], [760, 650], [760, 700], [700, 700]] },
];
