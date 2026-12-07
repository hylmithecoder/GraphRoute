// ---------------------------------------------------------------------------
// labelLayout.js — collision-avoiding placement for map labels (callouts).
//
// Pure geometry, no Leaflet/DOM: everything is in screen pixels. Given the
// label anchors (a vertex or an edge midpoint), each label's box size, and the
// things labels must not cover (vertex circles, route lines, other labels),
// pick a position for every label and the leader line that points from the
// label back to its anchor.
//
// Strategy (greedy, priority order = input order):
//   for each label, try rings of increasing distance around the anchor and,
//   on each ring, a fan of directions starting from the preferred one
//   (perpendicular to the route). Score each spot by what it would cover and
//   take the first spot that covers nothing, else the cheapest one.
// ---------------------------------------------------------------------------

const CELL = 24; // spatial-hash cell size (px) for route-line sample points

const LABEL_OVERLAP = 5000; // covering another label: never, if any other spot exists
const HARD = 1000; // covering a vertex
const OUTSIDE = 8000; // leaving the visible map (would be cut off): worst of all
const LINE_HIT = 6; // per route-line sample point covered
const LEADER_CROSS = 700; // leader line crossing an already placed label
const LEADER_VERTEX = 350; // leader line running over a vertex circle

function rectsOverlap(a, b, pad = 0) {
  return a.x - pad < b.x + b.w && a.x + a.w + pad > b.x && a.y - pad < b.y + b.h && a.y + a.h + pad > b.y;
}

function rectCircleOverlap(r, c) {
  const nx = Math.max(r.x, Math.min(c.x, r.x + r.w));
  const ny = Math.max(r.y, Math.min(c.y, r.y + r.h));
  return (nx - c.x) ** 2 + (ny - c.y) ** 2 < c.r * c.r;
}

/** Liang–Barsky style test: does segment p→q pass through rect r? */
function segmentHitsRect(p, q, r) {
  let t0 = 0;
  let t1 = 1;
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  const checks = [
    [-dx, p.x - r.x],
    [dx, r.x + r.w - p.x],
    [-dy, p.y - r.y],
    [dy, r.y + r.h - p.y],
  ];
  for (const [pp, qq] of checks) {
    if (pp === 0) {
      if (qq < 0) return false;
    } else {
      const t = qq / pp;
      if (pp < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 < t1;
}

/** Bucket route-line sample points so a box query only checks nearby cells. */
function buildPointGrid(points) {
  const grid = new Map();
  points.forEach((p) => {
    const key = `${Math.floor(p.x / CELL)}:${Math.floor(p.y / CELL)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(p);
  });
  return grid;
}

function countPointsInRect(grid, r) {
  let n = 0;
  const x0 = Math.floor(r.x / CELL);
  const x1 = Math.floor((r.x + r.w) / CELL);
  const y0 = Math.floor(r.y / CELL);
  const y1 = Math.floor((r.y + r.h) / CELL);
  for (let gx = x0; gx <= x1; gx++) {
    for (let gy = y0; gy <= y1; gy++) {
      const bucket = grid.get(`${gx}:${gy}`);
      if (!bucket) continue;
      for (const p of bucket) {
        if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) n++;
      }
    }
  }
  return n;
}

/**
 * Resample polylines (arrays of {x,y}) so consecutive points are at most
 * `step` px apart — long straight segments still block labels.
 */
export function samplePolylines(polylines, step = 10) {
  const out = [];
  polylines.forEach((line) => {
    for (let i = 0; i < line.length; i++) {
      const a = line[i];
      out.push(a);
      const b = line[i + 1];
      if (!b) continue;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.floor(len / step);
      for (let k = 1; k < n; k++) {
        out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
      }
    }
  });
  return out;
}

/** Where the segment from the box centre to `target` leaves the box. */
function boxExitPoint(box, target) {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = target.x - cx;
  const dy = target.y - cy;
  const tx = dx === 0 ? Infinity : box.w / 2 / Math.abs(dx);
  const ty = dy === 0 ? Infinity : box.h / 2 / Math.abs(dy);
  const t = Math.min(tx, ty, 1);
  return { x: cx + dx * t, y: cy + dy * t };
}

/**
 * @param {Array<{
 *   anchor: {x:number,y:number},   // vertex centre or edge midpoint (px)
 *   w: number, h: number,          // label box size (px)
 *   prefer: {x:number,y:number},   // preferred direction (any length)
 *   gap: number,                   // min distance label↔anchor (px)
 *   anchorRadius: number,          // leader stops this far from the anchor
 * }>} labels
 * @param {{ circles: Array<{x,y,r}>, linePoints: Array<{x,y}>, width: number, height: number }} scene
 * @returns {Array<{ box: {x,y,w,h}, leader: null | { from:{x,y}, to:{x,y} } }>}
 */
export function layoutCallouts(labels, scene) {
  const grid = buildPointGrid(scene.linePoints || []);
  const placed = [];
  const leaders = [];
  const margin = 4;

  return labels.map((label) => {
    const { anchor, w, h } = label;
    const plen = Math.hypot(label.prefer.x, label.prefer.y) || 1;
    const base = Math.atan2(label.prefer.y / plen, label.prefer.x / plen);
    const fan = [0, 1, -1, 2, -2, 3, -3, 4, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 3.5, -3.5];
    const rings = [label.gap, label.gap + 22, label.gap + 50, label.gap + 90, label.gap + 140, label.gap + 200, label.gap + 270, label.gap + 350];

    let best = null;
    search: for (let ri = 0; ri < rings.length; ri++) {
      for (let fi = 0; fi < fan.length; fi++) {
        const angle = base + (fan[fi] * Math.PI) / 4;
        const ux = Math.cos(angle);
        const uy = Math.sin(angle);
        // Push the box out so its near side sits `ring` px from the anchor.
        const cx = anchor.x + ux * (rings[ri] + w / 2);
        const cy = anchor.y + uy * (rings[ri] + h / 2);
        const box = { x: cx - w / 2, y: cy - h / 2, w, h };

        let score = ri * 3 + Math.abs(fan[fi]);
        if (box.x < margin || box.y < margin || box.x + w > scene.width - margin || box.y + h > scene.height - margin) {
          score += OUTSIDE;
        }
        for (const other of placed) if (rectsOverlap(box, other, 3)) score += LABEL_OVERLAP;
        for (const c of scene.circles) if (rectCircleOverlap(box, c)) score += HARD;
        score += countPointsInRect(grid, box) * LINE_HIT;

        const from = boxExitPoint(box, anchor);
        for (const other of placed) if (segmentHitsRect(from, anchor, shrink(other, 2))) score += LEADER_CROSS;
        for (const c of scene.circles) {
          // Ignore the circle the leader is pointing at (or that sits on the anchor).
          if (Math.hypot(c.x - anchor.x, c.y - anchor.y) <= c.r + 2) continue;
          if (segmentCircleDistance(from, anchor, c) < c.r) score += LEADER_VERTEX;
        }
        // ...and this label must not sit on an existing leader line.
        for (const l of leaders) if (segmentHitsRect(l.from, l.to, shrink(box, 2))) score += LEADER_CROSS;
        for (const l of leaders) {
          // Penalise crossing an existing leader (keeps arrows readable).
          if (segmentsCross(from, anchor, l.from, l.to)) score += LEADER_CROSS / 2;
        }

        if (!best || score < best.score) best = { score, box };
        if (score < 20) break search; // clean spot close to the anchor
      }
    }

    const box = best.box;
    placed.push(box);
    const from = boxExitPoint(box, anchor);
    const dist = Math.hypot(anchor.x - from.x, anchor.y - from.y);
    let leader = null;
    if (dist > label.anchorRadius + 6) {
      const t = (dist - label.anchorRadius) / dist;
      const to = { x: from.x + (anchor.x - from.x) * t, y: from.y + (anchor.y - from.y) * t };
      leader = { from, to };
      leaders.push({ from, to: anchor });
    }
    return { box, leader };
  });
}

function segmentCircleDistance(a, b, c) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((c.x - a.x) * dx + (c.y - a.y) * dy) / len2));
  return Math.hypot(a.x + dx * t - c.x, a.y + dy * t - c.y);
}

function shrink(r, d) {
  return { x: r.x + d, y: r.y + d, w: Math.max(0, r.w - 2 * d), h: Math.max(0, r.h - 2 * d) };
}

function segmentsCross(a, b, c, d) {
  const o = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b) && o(a, b, c) !== 0 && o(c, d, a) !== 0;
}
