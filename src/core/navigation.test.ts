import { describe, expect, it } from "vitest";
import { fromOsrm, fromValhalla, MT, synthesizeManeuvers, turnIcon, cumulativeM } from "./maneuvers";
import { buildTrip, dueCue, goToLeg, nowCue, project, rerouteLeg, spokenDistance, startState, track, viewOf, type Fix, type NavState, type Trip } from "./navigation";
import type { Plan, Segment, Station } from "./types";

// A little grid in metres around Madison: north = +lat, east = +lon.
const LAT0 = 43.07, LON0 = -89.4;
const at = (n: number, e: number): [number, number] => [LAT0 + n / 111_320, LON0 + e / (111_320 * Math.cos((LAT0 * Math.PI) / 180))];
const line = (...pts: [number, number][]) => pts.map(([n, e]) => at(n, e));
const st = (id: string, n: number, e: number): Station => { const [lat, lon] = at(n, e); return { id, name: id, lat, lon, bikesAvailable: 5, docksAvailable: 5, isRenting: true, isReturning: true }; };
const fixAt = (n: number, e: number, t: number, extra: Partial<Fix> = {}): Fix => { const [lat, lon] = at(n, e); return { lat, lon, accuracy: 8, t, ...extra }; };

describe("maneuvers", () => {
  it("reads Valhalla maneuvers (km lengths) and clamps indices", () => {
    const m = fromValhalla([
      { type: 1, instruction: "Bike north on Park Street.", verbal_pre_transition_instruction: "Bike north on Park Street.", begin_shape_index: 0, length: 0.4, time: 90, street_names: ["Park Street"] },
      { type: 15, instruction: "Turn left onto Gorham Street.", verbal_transition_alert_instruction: "Turn left onto Gorham Street.", begin_shape_index: 99, length: 0.2, time: 50 },
      { junk: true },
    ], 10);
    expect(m).toHaveLength(2);
    expect(m[0]).toMatchObject({ type: 1, street: "Park Street", lengthM: 400, begin: 0 });
    expect(m[1].begin).toBe(9);
    expect(turnIcon(m[1].type)).toBe("left");
  });

  it("turns OSRM steps into the same shape, placed by distance along the line", () => {
    const g = line([0, 0], [100, 0], [100, 100]);
    const m = fromOsrm([
      { distance: 100, duration: 25, name: "Park St", maneuver: { type: "depart" } },
      { distance: 100, duration: 25, name: "Gorham St", maneuver: { type: "turn", modifier: "right" } },
      { distance: 0, duration: 0, name: "", maneuver: { type: "arrive" } },
    ], cumulativeM(g));
    expect(m.map((x) => x.type)).toEqual([MT.Start, MT.Right, MT.Destination]);
    expect(m[1].begin).toBe(1);
    expect(m[1].instruction).toBe("Turn right onto Gorham St.");
  });

  it("works out turns from the line alone when the router sent none", () => {
    const g = line([0, 0], [100, 0], [200, 0], [200, -120], [200, -250]); // north, then west (a left)
    const m = synthesizeManeuvers(g);
    expect(m.map((x) => x.type)).toEqual([MT.Start, MT.Left, MT.Destination]);
    expect(m[1].begin).toBe(2);
  });
});

/** Walk 100 m north to dock A, ride 600 m (north 300, right, east 300) to B, walk 80 m east. */
function samplePlan(): Plan {
  const A = st("A", 100, 0), B = st("B", 300, 300);
  const walk1: Segment = { mode: "walk", durationMin: 1.2, distanceM: 100, geometry: line([0, 0], [100, 0]) };
  const ride: Segment = {
    mode: "bike", durationMin: 2.4, distanceM: 500, geometry: line([100, 0], [200, 0], [300, 0], [300, 150], [300, 300]),
    maneuvers: [
      { type: MT.Start, instruction: "Bike north on Park Street.", begin: 0, lengthM: 200, timeSec: 48, street: "Park Street" },
      { type: MT.Right, instruction: "Turn right onto Gorham Street.", verbalAlert: "Turn right onto Gorham Street.", verbalPre: "Turn right onto Gorham Street.", begin: 2, lengthM: 300, timeSec: 72, street: "Gorham Street" },
      { type: MT.Destination, instruction: "You have arrived at your destination.", begin: 4, lengthM: 0, timeSec: 0 },
    ],
  };
  const walk2: Segment = { mode: "walk", durationMin: 1, distanceM: 80, geometry: line([300, 300], [300, 380]) };
  return {
    id: "p", stations: [A, B], walkToDock: walk1, rides: [ride], walkFromDock: walk2, rideMinutes: 2.4, longestRideMinutes: 2.4,
    swapMinutes: 0, overageCost: 0, withinLimit: true, totalMinutes: 4.6, directRideMinutes: null, detourMinutes: 0, label: "",
  };
}
const dest = (() => { const [lat, lon] = at(300, 380); return { lat, lon }; })();

describe("buildTrip", () => {
  it("makes walk, ride, walk legs with a start, the turns and an arrival on each", () => {
    const trip = buildTrip(samplePlan(), dest, "Union South");
    expect(trip.legs.map((l) => l.kind)).toEqual(["walk", "ride", "walk"]);
    expect(trip.legs[2].final).toBe(true);
    const ride = trip.legs[1];
    expect(ride.steps.map((s) => s.icon)).toEqual(["depart", "right", "arrive"]);
    expect(ride.steps[1].at).toBeCloseTo(200, 0);
    expect(ride.steps[2].text).toBe("Arrive at B. Dock your bike.");
    expect(trip.legs[0].steps.at(-1)!.text).toBe("Arrive at A. Unlock a bike.");
    expect(ride.lengthM).toBeCloseTo(500, -1);
  });

  it("folds a walked shortcut into the ride leg and says when to get on the bike", () => {
    const p = samplePlan();
    p.rides[0] = { ...p.rides[0], geometry: line([150, 0], [200, 0], [300, 0], [300, 150], [300, 300]), walkBefore: { mode: "walk", durationMin: 0.5, distanceM: 50, geometry: line([100, 0], [150, 0]) }, maneuvers: p.rides[0].maneuvers!.map((m) => ({ ...m, begin: Math.max(0, m.begin - 0) })) };
    const ride = buildTrip(p, dest).legs[1];
    expect(ride.steps[0].walkBike).toBe(true);
    expect(ride.steps.some((s) => s.text.startsWith("Get on your bike"))).toBe(true);
    expect(ride.lengthM).toBeCloseTo(500, -1);
  });

  it("a walk-only plan is one final walk", () => {
    const p = { ...samplePlan(), walkOnly: true, stations: [], rides: [] };
    const trip = buildTrip(p, dest, "Home");
    expect(trip.legs).toHaveLength(1);
    expect(trip.legs[0]).toMatchObject({ kind: "walk", final: true, toName: "Home" });
  });
});

describe("tracking", () => {
  const trip = buildTrip(samplePlan(), dest, "Union South");
  const run = (fixes: Fix[], s: NavState = startState(0), tr: Trip = trip) => fixes.reduce((acc, f) => track(tr, acc, f), s);

  it("snaps the rider onto the route and measures to the next turn", () => {
    const s = run([fixAt(0, 0, 0), fixAt(50, 6, 30_000)]);
    expect(s.leg).toBe(0);
    expect(s.along).toBeCloseTo(50, 0);
    expect(s.offRoute).toBe(false);
    const v = viewOf(trip, s, 30_000)!;
    expect(v.next!.icon).toBe("arrive");
    expect(v.toNextM).toBeCloseTo(50, 0);
  });

  it("arrives at the dock and waits there, then moves on once the rider is riding the next leg", () => {
    let s = run([fixAt(0, 0, 0), fixAt(90, 0, 60_000)]);
    expect(s.arrived).toBe(true);
    expect(s.leg).toBe(0);
    expect(s.done).toBe(false);
    s = run([fixAt(150, 0, 120_000)], s);
    expect(s.leg).toBe(1);
    expect(s.arrived).toBe(false);
    expect(s.along).toBeCloseTo(50, 0);
  });

  it("catches up after a gap (app in the background): a fix far along the next leg jumps there", () => {
    const s = run([fixAt(0, 0, 0), fixAt(300, 120, 300_000)]);
    expect(s.leg).toBe(1);
    expect(s.along).toBeCloseTo(320, -1);
  });

  it("flags off-route only after several fixes away from the line", () => {
    let s = goToLeg(trip, startState(0), 1, 0);
    s = run([fixAt(150, 0, 0), fixAt(160, 90, 5_000)], s);
    expect(s.offRoute).toBe(false);
    s = run([fixAt(170, 95, 10_000), fixAt(180, 100, 15_000)], s);
    expect(s.offRoute).toBe(true);
    s = run([fixAt(250, 0, 20_000)], s);
    expect(s.offRoute).toBe(false);
  });

  it("a GPS fix with poor accuracy gets more slack", () => {
    let s = goToLeg(trip, startState(0), 1, 0);
    s = run([fixAt(150, 0, 0), fixAt(150, 55, 1000, { accuracy: 80 }), fixAt(160, 55, 2000, { accuracy: 80 }), fixAt(170, 55, 3000, { accuracy: 80 })], s);
    expect(s.offRoute).toBe(false);
  });

  it("finishes at the destination", () => {
    let s = goToLeg(trip, startState(0), 2, 0);
    s = run([fixAt(300, 310, 0), fixAt(300, 372, 30_000)], s);
    expect(s.done).toBe(true);
  });

  it("rerouting replaces the rest of the leg from where the rider is", () => {
    const seg: Segment = { mode: "bike", durationMin: 1.5, distanceM: 300, geometry: line([180, 100], [300, 100], [300, 300]) };
    const t2 = rerouteLeg(trip, 1, seg);
    expect(t2.legs[1].rerouted).toBe(true);
    expect(t2.legs[1].steps.at(-1)!.text).toBe("Arrive at B. Dock your bike.");
    expect(t2.legs[1].steps.some((x) => x.icon === "right")).toBe(true); // synthesized from the line
    let s = goToLeg(t2, startState(0), 1, 0);
    s = track(t2, s, fixAt(200, 100, 0));
    expect(s.distToRoute).toBeLessThan(5);
  });

  it("projection stays near the last position on a line that doubles back", () => {
    const leg = { geometry: line([0, 0], [100, 0], [100, 5], [0, 5]), cum: cumulativeM(line([0, 0], [100, 0], [100, 5], [0, 5])) };
    const p = (() => { const [lat, lon] = at(50, 3); return { lat, lon }; })();
    expect(project(leg, p, 0, 80).along).toBeCloseTo(50, 0); // outbound
    expect(project(leg, p, 120, 210).along).toBeGreaterThan(140); // return
  });
});

describe("estimates", () => {
  const trip = buildTrip(samplePlan(), dest);
  it("time left adds up the legs, scaled by the rider's pace once known", () => {
    const s = goToLeg(trip, startState(0), 1, 0, 0);
    const v0 = viewOf(trip, s, 0)!;
    expect(v0.tripLeftMin).toBeCloseTo(2.4 + 1, 1);
    expect(v0.rideLeftMin).toBeCloseTo(2.4, 1);
    // 400 m in (planned 1.92 min) after 3.84 min: riding at half the planned speed.
    const slow = track(trip, { ...s, fixes: 1, along: 380 }, fixAt(300, 200, 3.84 * 60_000));
    const v = viewOf(trip, slow, 3.84 * 60_000)!;
    expect(v.pace).toBeGreaterThan(1.7);
    expect(v.rideLeftMin!).toBeGreaterThan(0.48 * 1.7);
  });
});

describe("voice cues", () => {
  const trip = buildTrip(samplePlan(), dest, "Union South");
  const say = (s: NavState, spoken: Set<string>) => { const c = dueCue(trip, s, spoken, 0); if (c) spoken.add(c.key); return c?.text ?? null; };

  it("introduces the leg, warns ahead of a turn, then calls it at the turn, each once", () => {
    const spoken = new Set<string>();
    let s = goToLeg(trip, startState(0), 1, 0);
    s = track(trip, s, fixAt(100, 0, 0));
    expect(say(s, spoken)).toBe("Ride 2 minutes to B. Bike north on Park Street.");
    expect(say(s, spoken)).toBeNull(); // 200 m to the turn: not yet
    s = track(trip, s, fixAt(180, 0, 1000)); // 120 m to the turn
    expect(say(s, spoken)).toBe("In 400 feet, turn right onto Gorham Street.");
    expect(say(s, spoken)).toBeNull();
    s = track(trip, s, fixAt(290, 0, 3000)); // 10 m to the turn
    expect(say(s, spoken)).toBe("Turn right onto Gorham Street.");
    expect(say(s, spoken)).toBeNull();
  });

  it("announces arriving at a dock with what to do there", () => {
    const spoken = new Set<string>(["L0"]);
    const s = track(trip, track(trip, startState(0), fixAt(0, 0, 0)), fixAt(95, 0, 1));
    expect(say(s, spoken)).toBe("You're at A. Unlock a bike, then tap Got a bike.");
  });

  it("can say what's next on demand", () => {
    const s = track(trip, goToLeg(trip, startState(0), 1, 0), fixAt(150, 0, 0));
    expect(nowCue(trip, s, 0)).toBe("In 500 feet, turn right onto Gorham Street.");
  });

  it("speaks distances the way people say them", () => {
    expect(spokenDistance(30)).toBe("100 feet");
    expect(spokenDistance(150)).toBe("500 feet");
    expect(spokenDistance(450)).toBe("a quarter mile");
    expect(spokenDistance(800)).toBe("half a mile");
    expect(spokenDistance(1650)).toBe("1 mile");
    expect(spokenDistance(3300)).toBe("2.1 miles");
  });
});
