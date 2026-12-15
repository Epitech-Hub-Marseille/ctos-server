import { describe, expect, it } from "vitest";
import { validateCampusMap, type CampusMap } from "@ctos/contract";
import seed from "./marseille-adriana.json" with { type: "json" };
import { NoRouteError, findPlace, placeAt, planRoute } from "./routePlanner.js";

const fresh = (): CampusMap => structuredClone(seed) as unknown as CampusMap;
const entranceOf = (map: CampusMap): string => findPlace(map, "entrée principale")!.nodeId;

describe("the map read off the plans", () => {
  it("is consistent", () => {
    expect(validateCampusMap(fresh())).toEqual([]);
  });

  it("has every place reachable from the entrance once every keycard door is autonomous", () => {
    const map = fresh();
    for (const door of map.doors) door.autonomous = door.kind === "keycard";
    const start = findPlace(map, "entrée principale")!;
    const unreachable = map.places
      .filter((place) => {
        try {
          planRoute(map, start.nodeId, place.nodeId);
          return false;
        } catch {
          return true;
        }
      })
      // A manual door always needs a person.
      .map((place) => place.id);
    expect(unreachable.sort()).toEqual(["G:local-cta", "G:local-menage", "G:local-ssi", "L1:local-cta", "L1:mezz-cta", "L1:serveur", "L2:rgt"]);
  });

  it("finds a place by name, by alias and without accents", () => {
    const map = fresh();
    expect(findPlace(map, "Hall d'accueil")?.id).toBe("G:accueil");
    expect(findPlace(map, "ascenseur est")?.id).toBe("G:lift-est");
    expect(findPlace(map, "espace convivialite")?.id).toBe("L1:convivialite");
    expect(findPlace(map, "nowhere")).toBeUndefined();
  });

  it("tells which place a point is in", () => {
    const map = fresh();
    const labo = map.nodes.find((node) => node.id === "L1:labo:in")!;
    expect(placeAt(map, "L1", labo.x, labo.y)?.id).toBe("L1:labo");
  });
});

describe("routes", () => {
  it("uses open ways without any marking", () => {
    const map = fresh();
    const route = planRoute(map, entranceOf(map), findPlace(map, "ascenseur est")!.nodeId);
    expect(route.steps.map((step) => step.kind)).toEqual(["drive"]);
    expect(route.lengthM).toBeGreaterThan(20);
  });

  it("refuses a keycard door that is not autonomous and names it", () => {
    const map = fresh();
    expect(() => planRoute(map, entranceOf(map), findPlace(map, "poste de sécurité")!.nodeId)).toThrow(/Porte Poste de sécurité.*not marked autonomous/);
  });

  it("refuses a manual door whatever is marked", () => {
    const map = fresh();
    for (const door of map.doors) door.autonomous = door.kind === "keycard";
    expect(() => planRoute(map, entranceOf(map), findPlace(map, "local ménage")!.nodeId)).toThrow(/manual door/);
  });

  it("goes through an autonomous door in a door step and takes the lift between levels", () => {
    const map = fresh();
    map.doors.find((door) => door.id === "L1:labo:door")!.autonomous = true;
    const route = planRoute(map, entranceOf(map), findPlace(map, "grand labo")!.nodeId);
    const kinds = route.steps.map((step) => step.kind);
    expect(kinds).toEqual(["drive", "lift", "drive", "door", "drive"]);
    const lift = route.steps.find((step) => step.kind === "lift");
    expect(lift).toMatchObject({ fromLevelId: "G", toLevelId: "L1", liftId: "lift-ouest" });
    // The legs after a door start at the door.
    const door = map.doors.find((candidate) => candidate.id === "L1:labo:door")!;
    const after = route.steps[4];
    expect(after).toMatchObject({ kind: "drive", waypoints: [[door.x, door.y], expect.any(Array)] });
  });

  it("is an error when the goal is not on the map", () => {
    expect(() => planRoute(fresh(), entranceOf(fresh()), "nowhere")).toThrow(NoRouteError);
  });
});
