import { describe, expect, it } from "vitest";
import { availabilityRisk, effortMinutes, planRoutes, pruneDominated, rankPlans } from "./planner";
import type { RoutingProvider } from "./routing";
import type { LatLng, Plan, Segment, Station } from "./types";

const st = (id: string, lat: number, lon: number, bikes = 5, docks = 5, extra: Partial<Station> = {}): Station => ({
  id, name: id, lat, lon, bikesAvailable: bikes, docksAvailable: docks, isRenting: true, isReturning: true, ...extra,
});
const distM = (a: LatLng, b: LatLng) => Math.hypot((b.lat - a.lat) * 111_000, (b.lon - a.lon) * 111_000 * 0.73);

/** Straight-line fake router; `walkPenalty` makes some docks a much longer walk than they look (a lake in the way). */
function fake(walkPenalty: Record<string, number> = {}): RoutingProvider & { walkRows: number } {
  const p = {
    walkRows: 0,
    async route(mode: "walk" | "bike", from: LatLng, to: LatLng): Promise<Segment[]> {
      const d = distM(from, to);
      return [{ mode, distanceM: d, durationMin: d / (mode === "bike" ? 4 : 1.4) / 60, geometry: [[from.lat, from.lon], [to.lat, to.lon]] }];
    },
    async row(from: LatLng, targets: LatLng[]) { return targets.map((b) => distM(from, b) / 4 / 60); },
    async matrix(points: LatLng[]) { return points.map((a) => points.map((b) => distM(a, b) / 4 / 60)); },
    async walkRow(from: LatLng, targets: LatLng[]) {
      p.walkRows++;
      return targets.map((t) => distM(from, t) / 1.4 / 60 + (walkPenalty[(t as Station).id] ?? 0));
    },
  };
  return p;
}

describe("pick-up and drop-off docks", () => {
  const origin = { lat: 43.0, lon: -89.0 };
  const dest = { lat: 43.04, lon: -89.0 };

  it("uses real walking times: skips the dock that is near in a straight line but a long walk (across water)", async () => {
    const stations = [st("acrossLake", 43.0008, -89.0), st("b", 43.0, -89.0025), st("c", 42.9995, -89.003), st("d", 42.999, -89.0033), st("end", 43.0399, -89.0)];
    const plans = await planRoutes(origin, dest, stations, fake({ acrossLake: 25 }), { maxRideMinutes: 30, candidatesPerEnd: 2 });
    expect(plans.some((p) => p.stations[0].id === "acrossLake")).toBe(false);
  });

  it("prefers a dock a little further away that sits toward the destination over one behind you", async () => {
    // Both ~180 m away; "behind" adds the same distance again to the ride.
    const stations = [st("behind", 42.9984, -89.0), st("ahead", 43.0016, -89.0), st("side1", 43.0, -89.0045), st("side2", 43.0, -88.9955), st("end", 43.0399, -89.0)];
    const plans = await planRoutes(origin, dest, stations, fake(), { maxRideMinutes: 30, candidatesPerEnd: 1 });
    expect(plans[0].stations[0].id).toBe("ahead");
  });

  it("still works with a router that has no walking matrix", async () => {
    const { walkRow: _w, ...plain } = fake();
    const plans = await planRoutes(origin, dest, [st("a", 43.001, -89.0), st("end", 43.0399, -89.0)], plain as RoutingProvider, { maxRideMinutes: 30 });
    expect(plans[0].stations.map((s) => s.id)).toEqual(["a", "end"]);
  });

  it("asks for walking times once per end, not once per dock", async () => {
    const f = fake();
    const stations = Array.from({ length: 12 }, (_, i) => st(`s${i}`, 43.0 + (i % 6) * 0.0005, -89.0 + Math.floor(i / 6) * 0.0005)).concat([st("end", 43.0399, -89.0)]);
    await planRoutes(origin, dest, stations, f, { maxRideMinutes: 30 });
    expect(f.walkRows).toBe(2);
  });
});

describe("swap docks", () => {
  const origin = { lat: 43.0, lon: -89.0 };
  const far = { lat: 43.12, lon: -89.0 };
  it("never swaps at a station that takes bikes back but isn't renting (you'd be stuck there)", async () => {
    const stations = [st("start", 43.001, -89.0), st("end", 43.119, -89.0), st("noRent", 43.06, -89.0, 5, 5, { isRenting: false })];
    const plans = await planRoutes(origin, far, stations, fake(), { maxRideMinutes: 30 });
    expect(plans.some((p) => p.stations.some((s) => s.id === "noRent"))).toBe(false);
  });
});

describe("ranking", () => {
  const seg = (min: number): Segment => ({ mode: "bike", durationMin: min, distanceM: min * 240, geometry: [[43, -89], [43.01, -89]] });
  const walk = (min: number): Segment => ({ mode: "walk", durationMin: min, distanceM: min * 84, geometry: [[43, -89], [43.001, -89]] });
  const plan = (id: string, stations: Station[], rides: number[], walks: [number, number] = [3, 3]): Plan => {
    const rideMinutes = rides.reduce((a, b) => a + b, 0);
    const swaps = stations.length - 2;
    return {
      id, stations, walkToDock: walk(walks[0]), rides: rides.map(seg), walkFromDock: walk(walks[1]), rideMinutes,
      longestRideMinutes: Math.max(...rides), swapMinutes: swaps * 2, overageCost: 0, withinLimit: true,
      totalMinutes: walks[0] + walks[1] + rideMinutes + swaps * 2, directRideMinutes: null, detourMinutes: 0, label: "",
    };
  };
  const A = st("A", 43, -89), B = st("B", 43.01, -89), C = st("C", 43.02, -89), D = st("D", 43.03, -89);

  it("a dock with one bike left is a gamble", () => {
    expect(availabilityRisk(st("x", 0, 0, 1, 5), "start")).toBeGreaterThan(availabilityRisk(st("y", 0, 0, 2, 5), "start"));
    expect(availabilityRisk(st("y", 0, 0, 2, 5), "start")).toBeGreaterThan(availabilityRisk(st("z", 0, 0, 6, 5), "start"));
    expect(availabilityRisk(st("e", 0, 0, 5, 1), "end")).toBeGreaterThan(0);
  });

  it("among near-equal routes, the one from a well-stocked dock ranks first", () => {
    const risky = plan("risky", [st("A1", 43, -89, 1, 5), D], [20]);
    const safe = plan("safe", [A, D], [21]);
    expect(rankPlans([risky, safe])[0].id).toBe("safe");
  });

  it("an extra swap has to save real time to rank higher", () => {
    const one = plan("one", [A, B, D], [14, 14]);
    const two = plan("two", [A, B, C, D], [9, 8, 8]); // a minute quicker, one more swap
    expect(effortMinutes(two)).toBeGreaterThan(effortMinutes(one));
    expect(rankPlans([two, one])[0].id).toBe("one");
  });

  it("drops a route another beats on every count, keeps real trade-offs", () => {
    const best = plan("best", [A, D], [20]);
    const dupe = plan("dupe", [st("A2", 43, -89.0005), D], [20.2], [3.4, 3]); // same thing, a hair slower
    const lessWalk = plan("lessWalk", [B, D], [24], [0.5, 3]); // slower but much less walking: a real choice
    const slowDear = { ...plan("slowDear", [A, D], [40]), overageCost: 8, withinLimit: false };
    const kept = pruneDominated([best, dupe, lessWalk, slowDear]).map((p) => p.id);
    expect(kept).toEqual(["best", "lessWalk"]);
  });

  it("keeps a faster route that costs money (a real trade-off) and never drops custom or walk-only routes", () => {
    const free = plan("free", [A, B, D], [14, 14]);
    const paid = { ...plan("paid", [A, D], [26]), overageCost: 8, withinLimit: false, totalMinutes: 20 };
    const custom = { ...plan("custom", [A, B, D], [15, 15]) };
    const kept = pruneDominated([free, paid, custom]).map((p) => p.id);
    expect(kept).toEqual(["free", "paid", "custom"]);
  });
});
