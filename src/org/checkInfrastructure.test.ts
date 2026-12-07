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
