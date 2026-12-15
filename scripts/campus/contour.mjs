// The outline of a set of pixels, as a polygon in plan points.

/** The outline, in plan points, of the pixels for which `inside` is true. */
export function contour(inside, [X0, Y0, W, H], eps = 2.5) {
  // Directed unit edges around every pixel of the union, clockwise; the shared ones cancel.
  const next = new Map();
  const add = (a, b) => { const back = next.get(`${b}`); if (back && back.includes(`${a}`)) { back.splice(back.indexOf(`${a}`), 1); return; } const list = next.get(`${a}`) ?? []; list.push(`${b}`); next.set(`${a}`, list); };
  let box = [W, H, 0, 0];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!inside(x, y)) continue;
    box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];
  }
  for (let y = box[1]; y <= box[3]; y++) for (let x = box[0]; x <= box[2]; x++) {
    if (!inside(x, y)) continue;
    if (!inside(x, y - 1)) add([x, y], [x + 1, y]);
    if (!inside(x + 1, y)) add([x + 1, y], [x + 1, y + 1]);
    if (!inside(x, y + 1)) add([x + 1, y + 1], [x, y + 1]);
    if (!inside(x - 1, y)) add([x, y + 1], [x, y]);
  }
  // Follow the edges; keep the longest loop, which is the outer one.
  let best = [];
  while (next.size) {
    const [startKey] = next.keys();
    let key = startKey;
    const loop = [];
    for (;;) {
      const list = next.get(key);
      if (!list || !list.length) { next.delete(key); break; }
      const to = list.shift();
      if (!list.length) next.delete(key);
      loop.push(key.split(",").map(Number));
      key = to;
      if (key === startKey) break;
    }
    if (loop.length > best.length) best = loop;
  }
  return simplify(best.map(([x, y]) => [x + X0, y + Y0]), eps);
}

function simplify(points, eps) {
  const keep = (a, b, from, to) => {
    let worst = -1, at = -1;
    for (let i = from + 1; i < to; i++) {
      const [px, py] = points[i];
      const d = Math.abs((b[0] - a[0]) * (a[1] - py) - (a[0] - px) * (b[1] - a[1])) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1);
      if (d > worst) { worst = d; at = i; }
    }
    return worst > eps ? [at, worst] : null;
  };
  const marks = new Set([0, points.length - 1]);
  const todo = [[0, points.length - 1]];
  while (todo.length) {
    const [from, to] = todo.pop();
    const cut = keep(points[from], points[to], from, to);
    if (cut) { marks.add(cut[0]); todo.push([from, cut[0]], [cut[0], to]); }
  }
  const out = [...marks].sort((a, b) => a - b).map((i) => points[i]);
  if (out.length > 1 && out[0][0] === out.at(-1)[0] && out[0][1] === out.at(-1)[1]) out.pop();
  return out;
}

