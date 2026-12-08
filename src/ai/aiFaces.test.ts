import { describe, expect, it } from "vitest";
import type { Person } from "@ctos/contract";
import { describeFaces, faceLines } from "./aiFaces.js";

const box: [number, number, number, number] = [0.1, 0.1, 0.3, 0.4];
const person = (extra: Partial<Person>): Person => ({
  id: "p1", name: "Ada Martin", title: "Hub Director", role: "normal", departments: ["DIR Hub"], departmentIds: [], projects: [], systems: [],
  details: [], links: [], deviceIds: [], status: "enrolled", createdBy: "", createdAt: "", ...extra,
});

describe("describeFaces", () => {
  it("names_a_person_the_reader_may_know_with_the_surname_first", () => {
    const [face] = describeFaces([{ box, personId: "p1" }], [person({ photo: "abc" })]);
    expect(face).toMatchObject({ kind: "known", name: "Martin, Ada", title: "Hub Director", photoOf: "p1" });
  });

  it("reports_restricted_for_a_profile_the_reader_may_not_know_and_leaks_nothing", () => {
    const [face] = describeFaces([{ box, personId: "p1" }], [person({ restricted: true, photo: "abc" })]);
    expect(face).toEqual({ box, kind: "restricted", name: "Restricted, Restricted", title: "RESTRICTED" });
  });

  it("reports_restricted_when_the_matched_profile_is_not_in_the_readable_list", () => {
    expect(describeFaces([{ box, personId: "gone" }], [])[0]?.kind).toBe("restricted");
  });

  it("reports_an_unregistered_face_when_nobody_matches", () => {
    expect(describeFaces([{ box }], [person({})])[0]).toMatchObject({ kind: "unregistered", title: "FACIAL RECOGNITION FAILED" });
  });
});

describe("faceLines", () => {
  it("says_when_nobody_is_in_view", () => {
    expect(faceLines([])).toEqual(["No face in view"]);
  });

  it("tells_the_ai_that_its_access_level_blocks_a_restricted_face", () => {
    const lines = faceLines(describeFaces([{ box, personId: "p1" }], [person({ restricted: true })]));
    expect(lines[0]).toContain("Restricted, Restricted, RESTRICTED");
    expect(lines[0]).toContain("access level");
  });
});
