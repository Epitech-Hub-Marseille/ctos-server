# Geometry of the campus map

`G.mjs`, `L1.mjs`, `L2.mjs` hold the building in plan points (1 pt = 1/72 in on the 1:100 sheet, 28.3465 pt per metre, upright, y down).
`../build-campus-map.mjs` turns them into `src/campus/marseille-adriana.json`.

How the numbers were found:

- `tools/extract.mjs` reads the vector drawing of a plan PDF (needs `pdfjs-dist`) and writes every path with its colour. The partitions and
  walls are the black and green thick strokes, the evacuation route of the architect is the dashed green line (level 1), the door
  clearances are the dotted wheelchair squares.
- Room outlines follow partitions and façade. `area` is the surface written in the room on the plan: the outline is within a few percent
  of it, which is how a misplaced vertex shows.
- `tools/walls.mjs` keeps the wall segments of each level in `walls.json`. The build moves every doorway to the gap of the wall nearest to
  the drawn one and warns of any way that still crosses a wall. Doors marked `unchecked` are technical rooms whose door the plan does not show.
- `picture-boxes.json` is the crop of the plan picture of each level (`ctOS/public/campus/*.png`), in plan points. Redo the pictures when it changes.

Level 1 is different since the first floor was traced by hand over the plan in the UniFi design tool (`unifi-innerspace-floor_1-data.json`,
kept out of the repository because of its size):

- `tools/unifi-import.mjs` keeps the walls, door leaves and lifts of that trace in `unifi-l1.json`, moved onto the plan points of the PDF (the offset
  was found by laying the traced walls over the walls of the PDF).
- `unifi.mjs` cuts the plan by those walls: a room is the part around a `seed` point (areas match the plan labels within a few percent, which is
  how the registration was checked). Door leaves give the doors, the lift rectangles give the lifts, and the builder checks routes against them.
- `tools/route.mjs` finds the circulation paths of level 1 in the free space between the walls, away from them, between the ends and junctions
  it is given. Paste its output in `L1.mjs`.
- Rooms with no wall between them in the trace (1.7, convivialité, agrément, the toilets) keep the outline read off the PDF.
- The same file has the second floor (`Etage 2`), not used yet.

What is not on the map: the other tenants' premises (ERP N and X), the parking and the void above the amphitheatre; the east core on level 2.

## Ground floor

`G.mjs` is drawn only from the trace (`unifi-g.json`, imported with `node tools/unifi-import.mjs <export.json> g`). `G_MISSING_DOORS` in
`unifi.mjs` lists the doorways the plan draws and the trace lacks (they are needed to close a room). `tools/route-g.mjs` finds the backbone
paths in the free space of the trace; paste its output into `G.mjs` after a change of the trace.
