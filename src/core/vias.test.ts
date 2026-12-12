import { describe, expect, it } from "vitest";
import { buildCustomPlan } from "./planner";
import { OsrmProvider, osrmSteps, ValhallaProvider, type RoutingProvider } from "./routing";
import { buildTrip, rerouteLeg, viasAhead } from "./navigation";
import { decodeShare, encodeShare, shareFromPlan } from "./share";
import { assignHops, insertVia, MAX_VIAS, moveVia, removeVia, tripLine } from "./vias";
import { DEFAULT_PREFS, type LatLng, type Plan, type Segment, type Station } from "./types";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const dock = (id: string, lat: number, lon: number): Station => ({ id, name: id, lat, lon, bikesAvailable: 5, docksAvailable: 5, isRenting: true, isReturning: true });
const line = (a: LatLng, b: LatLng): [number, number][] => [[a.lat, a.lon], [b.lat, b.lon]];

/** A fake router that draws straight lines through every point it is given and remembers each request. */
function fakeProvider() {
  const calls: { mode: string; from: LatLng; to: LatLng; via?: LatLng[] }[] = [];
  const p: RoutingProvider = {
    async route(mode, from, to, _alt, _ex, via) {
      calls.push({ mode, from, to, via });
      const pts = [from, ...(via ?? []), to];
      const geometry = pts.map((x): [number, number] => [x.lat, x.lon]);
      return [{ mode, durationMin: 5 + (via?.length ?? 0), distanceM: 1000, geometry } as Segment];
    },
    async row() { return []; },
    async matrix() { return []; },
  };
  return { p, calls };
}

// A west-to-east trip along one latitude: origin, dock A, dock B, destination.
const O = { lat: 43.07, lon: -89.45 };
const A = dock("A", 43.07, -89.44);
const B = dock("B", 43.07, -89.40);
const D = { lat: 43.07, lon: -89.39 };

describe("pass-through points: which part of the trip they belong to", () => {
  it("puts a point on the hop it is beside", () => {
    expect(assignHops([O, A, B, D], [{ lat: 43.071, lon: -89.42 }])).toEqual([1]); // between the docks: the ride
    expect(assignHops([O, A, B, D], [{ lat: 43.071, lon: -89.446 }])).toEqual([0]); // between origin and A: the walk
    expect(assignHops([O, A, B, D], [{ lat: 43.071, lon: -89.395 }])).toEqual([2]); // the walk at the end
  });
  it("keeps the points in order and never sends a later one to an earlier hop", () => {
    const h = assignHops([O, A, B, D], [{ lat: 43.072, lon: -89.43 }, { lat: 43.072, lon: -89.41 }, { lat: 43.07, lon: -89.395 }]);
    expect(h).toEqual([1, 1, 2]);
    for (let i = 1; i < h.length; i++) expect(h[i]).toBeGreaterThanOrEqual(h[i - 1]);
  });
  it("skips the walk to a dock when told to (starting on your own bike)", () => {
    expect(assignHops([O, A, B, D], [{ lat: 43.071, lon: -89.446 }], 1)).toEqual([1]);
  });
});

describe("pass-through points: building a route", () => {
  it("routes each hop through its own points, in order", async () => {
    const { p, calls } = fakeProvider();
    const v1 = { lat: 43.075, lon: -89.43, label: "Picnic Point, Madison" };
    const v2 = { lat: 43.075, lon: -89.41 };
    const plan = await buildCustomPlan(O, D, [A, B], p, { maxRideMinutes: 30 }, [v1, v2]);
    const ride = calls.find((c) => c.mode === "bike")!;
    expect(ride.via).toEqual([{ lat: v1.lat, lon: v1.lon }, { lat: v2.lat, lon: v2.lon }]);
    expect(calls.filter((c) => c.mode === "walk").every((c) => !c.via)).toBe(true);
    expect(plan.vias?.map((v) => v.hop)).toEqual([1, 1]);
    expect(plan.vias?.[0].label).toBe("Picnic Point, Madison");
    expect(plan.rides[0].geometry).toHaveLength(4); // the drawn route really goes through both
  });
  it("a route without points is unchanged", async () => {
    const { p, calls } = fakeProvider();
    const plan = await buildCustomPlan(O, D, [A, B], p, { maxRideMinutes: 30 });
    expect(plan.vias).toBeUndefined();
    expect(calls.every((c) => !c.via)).toBe(true);
  });
});

describe("pass-through points: adding, moving, removing", () => {
  const plan = { walkToDock: { geometry: line(O, A) }, rides: [{ geometry: line(A, B) }], walkFromDock: { geometry: line(B, D) }, stations: [A, B] } as unknown as Plan;
  it("inserts by where the point falls along the route", () => {
    const first = insertVia(plan, { lat: 43.071, lon: -89.41 })!;
    const both = insertVia(plan, { lat: 43.071, lon: -89.43 }, first)!;
    expect(both.map((v) => v.lon)).toEqual([-89.43, -89.41]);
    expect(tripLine(plan).length).toBe(6);
  });
  it("refuses a duplicate and caps the number of points", () => {
    const one = insertVia(plan, { lat: 43.071, lon: -89.41 })!;
    expect(insertVia(plan, { lat: 43.07101, lon: -89.41 }, one)).toBeNull();
    const many = Array.from({ length: MAX_VIAS }, (_, i) => ({ lat: 43.07, lon: -89.44 + i * 0.004 }));
    expect(insertVia(plan, { lat: 43.08, lon: -89.42 }, many)).toBeNull();
  });
  it("moves and removes without reordering the rest", () => {
    const list = [{ lat: 1, lon: 1, label: "a" }, { lat: 2, lon: 2 }, { lat: 3, lon: 3 }];
    expect(removeVia(list, 1)).toEqual([{ lat: 1, lon: 1, label: "a" }, { lat: 3, lon: 3 }]);
    expect(moveVia(list, 0, { lat: 9, lon: 9 })).toEqual([{ lat: 9, lon: 9 }, { lat: 2, lon: 2 }, { lat: 3, lon: 3 }]);
  });
});

describe("pass-through points: the routers", () => {
  it("Valhalla gets them as via locations between the ends, without alternatives", async () => {
    let sent: any = null;
    const f = (async (_u: string, o: RequestInit) => {
      sent = JSON.parse(String(o.body));
      return json({ trip: { summary: { time: 120, length: 0.5 }, legs: [{ shape: "_c`|@~|`|@_ibE?", maneuvers: [] }] } });
    }) as unknown as typeof fetch;
    await new ValhallaProvider(DEFAULT_PREFS, f, "https://via.test").route("bike", { lat: 43, lon: -89 }, { lat: 43.01, lon: -89 }, true, undefined, [{ lat: 43.005, lon: -89.001 }]);
    expect(sent.locations).toHaveLength(3);
    expect(sent.locations[1]).toEqual({ lat: 43.005, lon: -89.001, type: "via" });
    expect(sent.alternates).toBeUndefined();
  });
  it("OSRM gets every point and its legs' steps are joined into one list", async () => {
    let url = "";
    const f = (async (u: string) => {
      url = u;
      return json({ code: "Ok", routes: [{ duration: 120, distance: 400, geometry: { coordinates: [[-89, 43], [-89, 43.0018], [-89, 43.0036]] }, legs: [
        { steps: [{ distance: 200, duration: 60, name: "Park St", maneuver: { type: "depart" } }, { distance: 0, duration: 0, name: "", maneuver: { type: "arrive" } }] },
        { steps: [{ distance: 200, duration: 60, name: "Park St", maneuver: { type: "depart" } }, { distance: 0, duration: 0, name: "", maneuver: { type: "arrive" } }] },
      ] }] });
    }) as unknown as typeof fetch;
    const [seg] = await new OsrmProvider(f).route("bike", { lat: 43, lon: -89 }, { lat: 43.0036, lon: -89 }, true, undefined, [{ lat: 43.0018, lon: -89 }]);
    expect(url).toContain("-89,43;-89,43.0018;-89,43.0036");
    expect(url).toContain("alternatives=false");
    expect(seg.maneuvers?.map((m) => m.instruction)).toEqual(["Head out on Park St.", "Continue onto Park St.", "You have arrived."]);
    expect(osrmSteps(undefined)).toEqual([]);
  });
});

describe("pass-through points: navigation and sharing", () => {
  it("each leg carries its points and a reroute keeps only the ones ahead", async () => {
    const { p } = fakeProvider();
    const plan = await buildCustomPlan(O, D, [A, B], p, { maxRideMinutes: 30 }, [{ lat: 43.07, lon: -89.43 }, { lat: 43.07, lon: -89.41 }]);
    const trip = buildTrip(plan, D);
    const ride = trip.legs.find((l) => l.kind === "ride")!;
    expect(ride.vias).toHaveLength(2);
    expect(trip.legs.filter((l) => l.kind === "walk").every((l) => !l.vias)).toBe(true);
    const ahead = viasAhead(ride, 1500); // past the first point (about 800 m in), before the second (about 2400 m in)
    expect(ahead).toEqual([{ lat: 43.07, lon: -89.41 }]);
    const i = trip.legs.indexOf(ride);
    const seg = { mode: "bike", durationMin: 3, distanceM: 900, geometry: line({ lat: 43.07, lon: -89.42 }, B) } as Segment;
    expect(rerouteLeg(trip, i, seg, undefined, ahead).legs[i].vias).toEqual(ahead);
    expect(rerouteLeg(trip, i, seg, { to: B, toName: "B", dockId: "B" }).legs[i].vias).toBeUndefined(); // heading to another dock instead
  });
  it("a shared link keeps the points; old links without them still open", async () => {
    const { p } = fakeProvider();
    const origin = { lat: 43.07, lon: -89.45, label: "Start" }, destination = { lat: 43.07, lon: -89.39, label: "End" };
    const plan = await buildCustomPlan(origin, destination, [A, B], p, { maxRideMinutes: 30 }, [{ lat: 43.075, lon: -89.42, label: "Library Mall" }]);
    const r = shareFromPlan(plan, { origin, destination, swapsOn: true, maxRide: 25, prefs: DEFAULT_PREFS });
    const back = decodeShare(encodeShare(r))!;
    expect(back.vias).toEqual([{ lat: 43.075, lon: -89.42, label: "Library Mall" }]);
    expect(decodeShare(encodeShare({ ...r, vias: undefined }))!.vias).toBeUndefined();
    expect(decodeShare(encodeShare({ ...r, vias: [{ lat: 10, lon: 10 }] }))).toBeNull(); // far outside the area
  });
});
