import type { CampusMap } from "@ctos/contract";
import type { ServerMessage } from "@ctos/contract/link";

export type MapPlan = Extract<ServerMessage, { type: "map.plan" }>["payload"];

/** One decimal is a tenth of a metre, plenty for a screen, and keeps the whole building inside a frame. */
const round = (value: number) => Math.round(value * 10) / 10;

/**
 * The map as the screen of a device draws it: outlines of the places and the dock, no plan pictures
 * (they are megabytes) and no graph, doors or routes. The device already knows where it is.
 */
export function mapPlanOf(map: CampusMap): MapPlan {
  return {
    version: map.version,
    levels: [...map.levels]
      .sort((a, b) => a.order - b.order)
      .map((level) => ({ id: level.id, name: level.name, order: level.order, width: round(level.bounds.maxX), height: round(level.bounds.maxY) })),
    places: map.places.map((place) => ({
      id: place.id,
      name: place.name,
      kind: place.kind,
      levelId: place.levelId,
      polygon: place.polygon.map(([x, y]) => [round(x), round(y)] as [number, number]),
    })),
    dock: map.dock ? { levelId: map.dock.levelId, x: round(map.dock.x), y: round(map.dock.y) } : undefined,
  };
}
