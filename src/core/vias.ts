import { haversine } from "./geo";
import type { LatLng, Plan, Via, ViaPoint } from "./types";

/**
 * Pass-through points ("Pass through here" on a long press while editing a route): spots the rider wants the route to
 * go through without stopping. They are kept in trip order; each one is routed as part of one hop of the trip
 * (walk to the first dock, a ride, or the walk to the destination).
 */

/** Most pass-through points on one route (each one is a location in a routing request). */
export const MAX_VIAS = 8;

/** The whole trip as one line, in order: walk, rides (with any walked bits), walk. */
export function tripLine(plan: Plan): [number, number][] {
  const g: [number, number][] = [...plan.walkToDock.geometry];
  for (const r of plan.rides) for (const s of [r.walkBefore, r, r.walkAfter]) if (s) g.push(...s.geometry);
  g.push(...plan.walkFromDock.geometry);
  return g;
}

/** Metres along `line` to the point on it closest to `p`, and how far `p` is from it (flat earth: fine across a city). */
export function alongLine(line: [number, number][], p: LatLng): { along: number; dist: number } {
  if (!line.length) return { along: 0, dist: Infinity };
  const kx = 111320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110540;
  const px = p.lon * kx, py = p.lat * ky;
  let best = { along: 0, dist: Math.hypot(line[0][1] * kx - px, line[0][0] * ky - py) };
  let walked = 0;
  for (let i = 1; i < line.length; i++) {
    const x1 = line[i - 1][1] * kx, y1 = line[i - 1][0] * ky, x2 = line[i][1] * kx, y2 = line[i][0] * ky;
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    const t = len ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (len * len))) : 0;
    const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    if (d < best.dist) best = { along: walked + t * len, dist: d };
    walked += len;
  }
  return best;
}

/**
 * Add a pass-through point to a route's list. It goes in where it falls along the route on screen (the part of the
 * route nearest to it), and the points already there keep their order. Null when the route already has the most allowed
 * or the point is (almost) one already on it.
 */
export function insertVia(plan: Plan, p: ViaPoint, current: ViaPoint[] = plan.vias ?? []): ViaPoint[] | null {
  if (current.length >= MAX_VIAS) return null;
  if (current.some((v) => haversine(v, p) < 15)) return null;
  const line = tripLine(plan);
  const at = alongLine(line, p).along;
  const clean = (v: ViaPoint): ViaPoint => ({ lat: v.lat, lon: v.lon, ...(v.label ? { label: v.label } : {}) });
  const next = current.map(clean);
  const i = next.findIndex((v) => alongLine(line, v).along > at);
  next.splice(i < 0 ? next.length : i, 0, clean(p));
  return next;
}

/** The list without point `i`. */
export function removeVia(list: ViaPoint[], i: number): ViaPoint[] {
  return list.filter((_, j) => j !== i).map(({ lat, lon, label }) => ({ lat, lon, ...(label ? { label } : {}) }));
}

/** The list with point `i` moved to `p` (it keeps its place in the order). */
export function moveVia(list: ViaPoint[], i: number, p: ViaPoint): ViaPoint[] {
  return list.map((v, j) => (j === i ? { lat: p.lat, lon: p.lon, ...(p.label ? { label: p.label } : {}) } : { lat: v.lat, lon: v.lon, ...(v.label ? { label: v.label } : {}) }));
}

/**
 * Which hop of the trip each pass-through point belongs to. `points` are the trip's stops in order (origin, docks,
 * destination), so hop h runs from points[h] to points[h + 1]. The points keep their order, and among the ways to spread
 * them over the hops, the one with the shortest straight-line trip wins. Hops before `minHop` are skipped (no walk to a
 * dock when you start on your own bike).
 */
export function assignHops(points: LatLng[], vias: LatLng[], minHop = 0): number[] {
  const H = points.length - 1;
  const m = vias.length;
  if (!m || H < 1) return vias.map(() => Math.max(0, Math.min(minHop, H - 1)));
  const lo = Math.max(0, Math.min(minHop, H - 1));
  const d = haversine;
  const hopLen = Array.from({ length: H }, (_, h) => d(points[h], points[h + 1]));
  const pre = [0];
  for (let h = 0; h < H; h++) pre.push(pre[h] + hopLen[h]);
  const between = (a: number, b: number) => (b > a ? pre[b] - pre[a] : 0); // whole hops a..b-1
  const cost: number[][] = vias.map(() => Array(H).fill(Infinity));
  const back: number[][] = vias.map(() => Array(H).fill(-1));
  for (let h = lo; h < H; h++) cost[0][h] = between(0, h) + d(points[h], vias[0]);
  for (let i = 1; i < m; i++) {
    for (let h2 = lo; h2 < H; h2++) {
      for (let h = lo; h <= h2; h++) {
        if (cost[i - 1][h] === Infinity) continue;
        const step = h2 === h
          ? d(vias[i - 1], vias[i])
          : d(vias[i - 1], points[h + 1]) + between(h + 1, h2) + d(points[h2], vias[i]);
        const c = cost[i - 1][h] + step;
        if (c < cost[i][h2]) { cost[i][h2] = c; back[i][h2] = h; }
      }
    }
  }
  let bestH = lo;
  let best = Infinity;
  for (let h = lo; h < H; h++) {
    const c = cost[m - 1][h] + d(vias[m - 1], points[h + 1]) + between(h + 1, H);
    if (c < best) { best = c; bestH = h; }
  }
  const out = Array(m).fill(lo);
  for (let i = m - 1, h = bestH; i >= 0; i--) { out[i] = h; h = back[i][h]; }
  return out;
}

/** The pass-through points of one hop, in order, as plain points for a routing request. */
export function viasOfHop(vias: Via[] | undefined, hop: number): LatLng[] {
  return (vias ?? []).filter((v) => v.hop === hop).map((v) => ({ lat: v.lat, lon: v.lon }));
}

/** Short words for a point, for lists and the map. */
export function viaName(v: ViaPoint): string {
  return v.label?.split(",")[0]?.trim() || `${v.lat.toFixed(4)}, ${v.lon.toFixed(4)}`;
}
