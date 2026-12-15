// Corridor sections of a level that has no trace: the part of the floor within `reach` plan points of each chain of the backbone, measured
// along the floor (a wall stops it), is the section of that chain. Rooms and other places are blocked, so a section never leaks into them.
import { contour } from "./contour.mjs";

export function reachSections({ frame: [X0, Y0, W, H], walls, blocked = [], chains, reach = 70 }) {
  const C = 2, w = Math.ceil(W / C), h = Math.ceil(H / C);
  const solid = new Uint8Array(w * h);
  for (const [x1, y1, x2, y2] of walls) {
    const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / C) + 1;
    for (let i = 0; i <= n; i++) {
      const x = Math.round((x1 + ((x2 - x1) * i) / n - X0) / C), y = Math.round((y1 + ((y2 - y1) * i) / n - Y0) / C);
      if (x >= 0 && y >= 0 && x < w && y < h) solid[y * w + x] = 1;
    }
  }
  const inPoly = (x, y, poly) => { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside; } return inside; };
  for (const poly of blocked) {
    const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
    for (let y = Math.max(0, Math.floor((Math.min(...ys) - Y0) / C)); y <= Math.min(h - 1, Math.ceil((Math.max(...ys) - Y0) / C)); y++) for (let x = Math.max(0, Math.floor((Math.min(...xs) - X0) / C)); x <= Math.min(w - 1, Math.ceil((Math.max(...xs) - X0) / C)); x++) if (inPoly(x * C + X0, y * C + Y0, poly)) solid[y * w + x] = 1;
  }
  const owner = new Int16Array(w * h).fill(-1);
  const dist = new Int16Array(w * h).fill(32000);
  let queue = [];
  const names = Object.keys(chains);
  names.forEach((name, g) => {
    const pts = chains[name];
    for (let s = 0; s < pts.length - 1; s++) {
      const [a, b] = [pts[s], pts[s + 1]];
      const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / C) + 1;
      for (let i = 0; i <= n; i++) {
        const x = Math.round((a[0] + ((b[0] - a[0]) * i) / n - X0) / C), y = Math.round((a[1] + ((b[1] - a[1]) * i) / n - Y0) / C);
        const k = y * w + x;
        if (x < 0 || y < 0 || x >= w || y >= h || owner[k] !== -1) continue;
        owner[k] = g; dist[k] = 0; queue.push(k);
      }
    }
  });
  // Walking out from the paths, a step at a time: the first chain to reach a cell keeps it.
  const limit = Math.round(reach / C);
  for (let step = 0; step < limit && queue.length; step++) {
    const next = [];
    for (const k of queue) {
      const x = k % w;
      for (const q of [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k - w, k + w]) {
        if (q < 0 || q >= w * h || solid[q] || owner[q] !== -1) continue;
        owner[q] = owner[k]; dist[q] = step + 1; next.push(q);
      }
    }
    queue = next;
  }
  return Object.fromEntries(names.map((name, g) => [name, contour((x, y) => x >= 0 && y >= 0 && x < w && y < h && owner[y * w + x] === g, [0, 0, w, h], 1.2).map(([x, y]) => [Math.round(x * C + X0), Math.round(y * C + Y0)])]));
}
