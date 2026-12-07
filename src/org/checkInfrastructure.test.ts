import type { Asset } from "@ctos/contract";
import { describe, expect, it } from "vitest";
import { checkInfrastructure } from "./checkInfrastructure.js";

const rack: Asset = { id: "r", kind: "rack", name: "Rack A", units: 12 };
const server = (id: string, unit: number, units = 2): Asset => ({ id, kind: "server", name: id, rackId: "r", unit, units });
const check = (assets: Asset[], links: Array<{ from: string; to: string }> = []) =>
  checkInfrastructure({ assets, links: links.map((link, i) => ({ id: String(i), medium: "copper", ...link })), zones: [] }, new Set(["p"]));

describe("checkInfrastructure", () => {
  it("accepts_equipment_stacked_without_overlap", () => {
    expect(check([rack, server("a", 1), server("b", 3)])).toEqual([]);
  });
  it("reports_a_collision_once", () => {
    expect(check([rack, server("a", 1), server("b", 2)])).toEqual(["a and b share a unit in Rack A"]);
  });
  it("reports_equipment_above_the_top_of_the_rack", () => {
    expect(check([rack, server("a", 12)])).toEqual(["a does not fit in Rack A, which has 12 units"]);
  });
  it("refuses_mounting_in_something_that_is_not_a_rack", () => {
    expect(check([{ ...rack, kind: "server" }, server("a", 1)])).toEqual(["a cannot be mounted there"]);
  });
  it("refuses_a_connection_to_nothing_or_to_itself", () => {
    expect(check([rack], [{ from: "r", to: "x" }, { from: "r", to: "r" }])).toHaveLength(2);
  });
});

describe("ports", () => {
  const sw: Asset = { id: "a", kind: "switch", name: "Core", ports: [{ id: "p1", name: "Gi0/1", type: "gbe" }] };
  const pc: Asset = { id: "b", kind: "workstation", name: "PC" };
  const link = (id: string, fromPort: string) => ({ id, from: "a", to: "b", medium: "copper" as const, fromPort });
  const run = (links: ReturnType<typeof link>[]) => checkInfrastructure({ assets: [sw, pc], links, zones: [] }, new Set());

  it("accepts_a_port_that_exists", () => {
    expect(run([link("1", "p1")])).toEqual([]);
  });
  it("refuses_an_unknown_port_or_two_cables_in_one", () => {
    expect(run([link("1", "nope")])).toEqual(["A connection uses a port Core does not have"]);
    expect(run([link("1", "p1"), link("2", "p1")])).toEqual(["Gi0/1 of Core has two connections"]);
  });
});
