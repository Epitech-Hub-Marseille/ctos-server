import type { Person } from "@ctos/contract";

/** What the visual shell says for a face the reader may not know, as the profiler of the robot does. */
export const RESTRICTED_NAME = "Restricted, Restricted";
export const RESTRICTED_TITLE = "RESTRICTED";
export const UNREGISTERED_NAME = "Profile not registered in ctZNOS";
export const UNREGISTERED_TITLE = "FACIAL RECOGNITION FAILED";

/** Faces older than this are no longer in view. The robot sends a new answer about twice a second. */
export const FACES_FRESH_MS = 2500;

/** Where a face is in the picture as left, top, right, bottom shares, and who the server found. */
export interface FaceMark {
  box: [number, number, number, number];
  personId?: string;
}

/**
 * One face as an AI and the people watching it may see it. A restricted or unregistered face carries
 * no name, no photo and no facts: only what the profiler card says in their place.
 */
export interface SeenFace {
  box: [number, number, number, number];
  kind: "known" | "restricted" | "unregistered";
  name: string;
  title?: string;
  role?: string;
  departments?: string[];
  clearances?: { code: string; name: string; site?: string; color?: string }[];
  /** Id of the profile whose photo the view may fetch, only for a known face with a photo. */
  photoOf?: string;
}

/** "Ada Martin" becomes "Martin, Ada", like the cards on the robot and in the console. */
export function surnameFirst(name: string): string {
  const space = name.indexOf(" ");
  return space < 0 ? name : `${name.slice(space + 1)}, ${name.slice(0, space)}`;
}

/** `people` must already be the list as the reader may know it (redacted), so nothing is leaked here. */
export function describeFaces(marks: FaceMark[], people: Person[]): SeenFace[] {
  return marks.map((mark): SeenFace => {
    const person = mark.personId ? people.find((candidate) => candidate.id === mark.personId) : undefined;
    if (!person) {
      // A face the server matched to a profile the reader cannot read is restricted. One nobody matched is unregistered.
      return mark.personId
        ? { box: mark.box, kind: "restricted", name: RESTRICTED_NAME, title: RESTRICTED_TITLE }
        : { box: mark.box, kind: "unregistered", name: UNREGISTERED_NAME, title: UNREGISTERED_TITLE };
    }
    if (person.restricted) return { box: mark.box, kind: "restricted", name: RESTRICTED_NAME, title: RESTRICTED_TITLE };
    return {
      box: mark.box,
      kind: "known",
      name: surnameFirst(person.name),
      ...(person.title ? { title: person.title } : {}),
      role: person.role,
      departments: person.departments,
      clearances: (person.clearances ?? []).map(({ code, name, site, color }) => ({ code, name, ...(site ? { site } : {}), ...(color ? { color } : {}) })),
      ...(person.displayPhoto ?? person.photo ? { photoOf: person.id } : {}),
    };
  });
}

/** One line per face for the text shell. */
export function faceLines(faces: SeenFace[]): string[] {
  if (faces.length === 0) return ["No face in view"];
  return faces.map((face, index) => {
    const label = `Face ${index + 1}: ${face.name}${face.title ? `, ${face.title}` : ""}`;
    if (face.kind === "restricted") return `${label} (your access level does not allow this profile)`;
    if (face.kind === "unregistered") return `${label} (nobody matches this face)`;
    return face.departments?.length ? `${label}, ${face.departments.join(" / ")}` : label;
  });
}
