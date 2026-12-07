import type { ClearancePreset } from "@ctos/contract";

const GREEN = "#3ddc97";
const BLUE = "#7f9bff";
const VIOLET = "#a24bff";
const AMBER = "#ffb020";
const ORANGE = "#ff5a3c";
const RED = "#e5243b";
const GREY = "#9b9b9b";

/** A preset from codes, names and colours, listed lowest first. */
const scale = (id: string, name: string, entries: [string, string, string][]): ClearancePreset => ({
  id,
  name,
  levels: entries.map(([code, label, color], rank) => ({ code, name: label, color, rank })),
});

/** Ready made kinds. The names that follow government schemes carry no accreditation. */
export const CLEARANCE_PRESETS: ClearancePreset[] = [
  scale("epitech-pedagogie", "Epitech Pédagogie", [
    ["EDU", "Étudiant", GREEN], ["APE", "Assistant pédagogique", BLUE], ["PGO", "Pédagogue", AMBER], ["DIR", "Directeur pédagogique", RED],
  ]),
  scale("epitech-hub", "Epitech Hub", [
    ["NA", "Non affilié", GREY], ["ETA", "Étudiant affilié", GREEN], ["MEM", "Membre du personnel", BLUE],
    ["RESP", "Responsable", AMBER], ["ADM", "Administrateur", ORANGE], ["DIR", "Directeur du Hub", RED],
  ]),
  scale("epitech-administratif", "Epitech Administratif", [
    ["NA", "Non affilié", GREY], ["EDU", "Étudiant", GREEN], ["MEM", "Membre du personnel", BLUE],
    ["RESP", "Responsable de département", AMBER], ["DIR", "Directeur de campus", RED],
  ]),
  scale("numbered", "Numbered 0 to 5", [["0", "Level 0", GREY], ["1", "Level 1", GREEN], ["2", "Level 2", BLUE], ["3", "Level 3", AMBER], ["4", "Level 4", ORANGE], ["5", "Level 5", RED]]),
  scale("lettered", "Lettered E to A", [["E", "Class E", GREY], ["D", "Class D", GREEN], ["C", "Class C", BLUE], ["B", "Class B", AMBER], ["A", "Class A", RED]]),
  scale("corporate", "Corporate (ISO 27001 style)", [["PUB", "Public", GREEN], ["INT", "Internal", BLUE], ["CON", "Confidential", AMBER], ["RES", "Restricted", RED]]),
  scale("nato", "NATO", [["NU", "NATO Unclassified", GREEN], ["NR", "NATO Restricted", BLUE], ["NC", "NATO Confidential", AMBER], ["NS", "NATO Secret", ORANGE], ["CTS", "Cosmic Top Secret", RED]]),
  scale("france", "France (IGI 1300)", [["NP", "Non protégé", GREEN], ["DR", "Diffusion Restreinte", BLUE], ["S", "Secret", VIOLET], ["TS", "Très Secret", RED]]),
  scale("us", "United States", [["U", "Unclassified", GREEN], ["CUI", "Controlled Unclassified", BLUE], ["C", "Confidential", AMBER], ["S", "Secret", ORANGE], ["TS", "Top Secret", RED]]),
];
