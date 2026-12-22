import type { CampusMap } from "@ctos/contract";
import { MAX_FRAME_BYTES, parseServerMessage } from "@ctos/contract/link";
import { describe, expect, it } from "vitest";
import seed from "./marseille-adriana.json" with { type: "json" };
import { mapPlanOf } from "./mapPlan.js";

describe("the map for the screen of a robot", () => {
  const map = seed as unknown as CampusMap;

  it("is_a_valid_frame_that_fits_with_room_to_spare", () => {
    const frame = JSON.stringify({ v: 1, id: "x", type: "map.plan", ts: 1, seq: 1, payload: mapPlanOf(map) });
    expect(parseServerMessage(frame)).toMatchObject({ ok: true });
    expect(Buffer.byteLength(frame)).toBeLessThan(MAX_FRAME_BYTES / 2);
  });

  it("keeps_every_place_and_the_levels_in_floor_order", () => {
    const plan = mapPlanOf(map);
    expect(plan.places).toHaveLength(map.places.length);
    expect(plan.levels.map((level) => level.order)).toEqual([...plan.levels.map((level) => level.order)].sort((a, b) => a - b));
  });

  it("rounds_to_a_tenth_of_a_metre", () => {
    const plan = mapPlanOf({ ...map, levels: [{ ...map.levels[0]!, bounds: { minX: 0, minY: 0, maxX: 12.3456, maxY: 7.891 } }] });
    expect(plan.levels[0]).toMatchObject({ width: 12.3, height: 7.9 });
  });
});
