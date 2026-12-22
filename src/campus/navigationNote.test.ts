import type { CampusMap } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import seed from "./marseille-adriana.json" with { type: "json" };
import { navigationNote } from "./navigationNote.js";
import { NoRouteError } from "./routePlanner.js";

const map = seed as unknown as CampusMap;

describe("navigationNote", () => {
  const near = map.places.find((place) => place.levelId === "G" && place.id === "G:sortie-1")!;
  const far = map.places.find((place) => place.levelId === "G" && place.id !== near.id && place.kind !== "lift")!;

  it("draws the route between two places and names the tab after where it goes", () => {
    const note = navigationNote(map, near.id, far.name);
    expect(note.tab).toBe(`To ${far.name}`.slice(0, 40));
    expect(note.lines[0]).toContain("You are here");
    expect(note.strokes.some((stroke) => stroke.color === "#35c7ff")).toBe(true);
    // the red ring marks the start and the green one the goal
    expect(note.strokes.filter((stroke) => stroke.color === "#ff3b47" || stroke.color === "#7dff9a")).toHaveLength(2);
    for (const stroke of note.strokes) for (const [x, y] of stroke.points) expect(x >= 0 && x <= 1 && y >= 0 && y <= 1).toBe(true);
  });

  it("says what the picture cannot when the route changes level", () => {
    const upstairs = map.places.find((place) => place.levelId === "L1" && place.kind !== "lift")!;
    const note = navigationNote(map, near.id, upstairs.name);
    expect(note.lines.join("\n")).toMatch(/Take .* from .* to /);
  });

  it("refuses a screen that is not marked, an unknown place, and a goal that is where the screen is", () => {
    expect(() => navigationNote(map, "nowhere", far.name)).toThrow(NoRouteError);
    expect(() => navigationNote(map, near.id, "the moon")).toThrow(/no place called/);
    expect(() => navigationNote(map, near.id, near.name)).toThrow(/already/);
  });
});
