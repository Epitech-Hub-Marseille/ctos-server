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

What is not on the map: the other tenants' premises (ERP N and X), the parking and the void above the amphitheatre; the east core on level 2.
