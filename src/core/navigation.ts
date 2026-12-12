import { SWAP_MINUTES } from "../config";
import { haversine } from "./geo";
import { bearingOf, cumulativeM, isPassive, MT, synthesizeManeuvers, turnIcon, type Maneuver, type TurnIcon } from "./maneuvers";
import type { LatLng, Plan, Segment } from "./types";
import { viasOfHop } from "./vias";

/**
 * In-app turn-by-turn navigation, UI-free: the trip as legs with instructions, GPS fixes snapped onto the route,
 * progress, arrival at docks, off-route detection, what to say and when, and time estimates.
 */

export interface NavStep {
  type: number;
  icon: TurnIcon;
  /** Written instruction. */
  text: string;
  /** Spoken heads-up before it (the app adds "In 500 feet, …"). */
  alert: string;
  /** Spoken right at it. */
  pre: string;
  street?: string;
  /** Metres along the leg where it happens. */
  at: number;
  /** Part of a ride walked with the bike (a short cut around a one-way loop). */
  walkBike?: boolean;
}

export interface TripLeg {
  kind: "walk" | "ride";
  /** Where the leg ends: a dock or the destination. */
  to: LatLng;
  toName: string;
  /** The dock this leg ends at (not set for the destination). */
  dockId?: string;
  /** A ride that ends at a dock where you swap onto another bike. */
  swap?: boolean;
  /** The last leg of the trip. */
  final?: boolean;
  geometry: [number, number][];
  /** Metres along the leg at each vertex. */
  cum: number[];
  lengthM: number;
  minutes: number;
  /** Instructions in order: a start, the turns, and the arrival. */
  steps: NavStep[];
  /** Set after a reroute: the leg now starts where the rider was. */
  rerouted?: boolean;
  /** Points the rider asked this leg to pass through, in order (a reroute keeps the ones still ahead). */
  vias?: LatLng[];
}

export interface Trip { legs: TripLeg[] }

/** Within this many metres of a leg's end counts as arriving. */
export const ARRIVE_M = 35;

const lowerFirst = (t: string) => (t ? t[0].toLowerCase() + t.slice(1) : t);
const ensureDot = (t: string) => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

function stepsFrom(seg: Segment, offsetM: number, offsetIdx: number, cum: number[], walkBike: boolean): NavStep[] {
  const list: Maneuver[] = seg.maneuvers?.length ? seg.maneuvers : synthesizeManeuvers(seg.geometry);
  return list.map((m): NavStep => {
    const at = cum[Math.min(cum.length - 1, offsetIdx + m.begin)] ?? offsetM;
    const text = ensureDot(m.instruction || "Continue.");
    return {
      type: m.type,
      icon: turnIcon(m.type),
      text,
      alert: ensureDot(m.verbalAlert || text),
      pre: ensureDot(m.verbalPre || m.verbalAlert || text),
      ...(m.street ? { street: m.street } : {}),
      at: Math.max(offsetM, at),
      ...(walkBike ? { walkBike: true } : {}),
    };
  });
}

const isStart = (t: number) => t === MT.Start || t === MT.StartLeft || t === MT.StartRight;
const isEnd = (t: number) => t === MT.Destination || t === MT.DestinationLeft || t === MT.DestinationRight;

function arrivalText(leg: Pick<TripLeg, "kind" | "toName" | "swap" | "final" | "dockId">): string {
  if (leg.kind === "walk") return leg.final || !leg.dockId ? `Arrive at ${leg.toName}.` : `Arrive at ${leg.toName}. Unlock a bike.`;
  return leg.swap ? `Arrive at ${leg.toName}. Dock your bike, then rent another.` : `Arrive at ${leg.toName}. Dock your bike.`;
}

/** Join route pieces (walk the bike, ride, walk the bike) into one leg line with instructions on it. */
function makeLeg(meta: Omit<TripLeg, "geometry" | "cum" | "lengthM" | "steps" | "minutes">, pieces: { seg: Segment; walkBike: boolean }[], minutes: number): TripLeg {
  const geometry: [number, number][] = [];
  const offsets: number[] = [];
  for (const { seg } of pieces) {
    const g = seg.geometry;
    const joinsLast = geometry.length && g.length && haversine({ lat: geometry[geometry.length - 1][0], lon: geometry[geometry.length - 1][1] }, { lat: g[0][0], lon: g[0][1] }) < 0.5;
    // An index offset of -1 when the first point repeats the last one, so maneuver indices still line up.
    offsets.push(joinsLast ? geometry.length - 1 : geometry.length);
    geometry.push(...(joinsLast ? g.slice(1) : g));
  }
  const cum = cumulativeM(geometry);
  const lengthM = cum[cum.length - 1] ?? 0;
  let steps: NavStep[] = [];
  pieces.forEach(({ seg, walkBike }, n) => {
    let s = stepsFrom(seg, cum[offsets[n]] ?? 0, offsets[n], cum, walkBike);
    const firstPiece = n === 0, lastPiece = n === pieces.length - 1;
    if (!firstPiece) s = s.map((x) => (isStart(x.type) ? retitleJoin(x, walkBike, pieces[n - 1].walkBike) : x));
    if (!lastPiece) s = s.filter((x) => !isEnd(x.type));
    if (walkBike && firstPiece && s.length && isStart(s[0].type)) {
      s[0] = { ...s[0], text: "Walk your bike a short way to skip a loop.", alert: "Walk your bike a short way to skip a loop.", pre: "Walk your bike a short way to skip a loop." };
    }
    steps.push(...s);
  });
  if (!steps.length || !isStart(steps[0].type)) steps.unshift({ type: MT.Start, icon: "depart", text: "Head out along the route.", alert: "Head out along the route.", pre: "Head out along the route.", at: 0 });
  const arrive = arrivalText(meta);
  const last = steps[steps.length - 1];
  const arrival: NavStep = { type: MT.Destination, icon: "arrive", text: arrive, alert: arrive, pre: arrive, at: lengthM };
  if (isEnd(last.type)) steps[steps.length - 1] = { ...arrival, ...(last.walkBike ? { walkBike: true } : {}) };
  else steps.push(arrival);
  // Instructions in order and on the line; two at the same spot keep the later one (a start replaced by a turn, say).
  steps = steps.map((x) => ({ ...x, at: Math.min(lengthM, Math.max(0, x.at)) }));
  const out: NavStep[] = [];
  for (const x of steps) {
    const prev = out[out.length - 1];
    if (prev && x.at < prev.at) x.at = prev.at;
    if (prev && x.at - prev.at < 3 && !isStart(prev.type) && !isEnd(x.type)) out[out.length - 1] = x;
    else out.push(x);
  }
  return { ...meta, geometry, cum, lengthM, minutes, steps: out };
}

/** Where a ride piece meets a walked piece, the router's "start" becomes "get on / off the bike". */
function retitleJoin(x: NavStep, walkBike: boolean, prevWalkBike: boolean): NavStep {
  if (walkBike && !prevWalkBike) return { ...x, text: "Get off and walk your bike to the dock.", alert: "Get off and walk your bike the rest of the way.", pre: "Get off and walk your bike the rest of the way." };
  if (!walkBike && prevWalkBike) return { ...x, text: `Get on your bike. ${x.text}`, alert: `Get on your bike. ${x.alert}`, pre: `Get on your bike. ${x.pre}` };
  return x;
}

/** The plan as legs to navigate. */
export function buildTrip(plan: Plan, destination: LatLng, destinationName = "your destination"): Trip {
  const legs: TripLeg[] = [];
  const st = plan.stations;
  if (plan.walkOnly || !st.length) {
    if (plan.walkToDock.geometry.length > 1)
      legs.push(makeLeg({ kind: "walk", to: destination, toName: destinationName, final: true }, [{ seg: plan.walkToDock, walkBike: false }], plan.walkToDock.durationMin));
    return { legs };
  }
  const vias = (hop: number) => { const v = viasOfHop(plan.vias, hop); return v.length ? { vias: v } : {}; };
  if (plan.walkToDock.geometry.length > 1)
    legs.push(makeLeg({ kind: "walk", to: st[0], toName: st[0].name, dockId: st[0].id, ...vias(0) }, [{ seg: plan.walkToDock, walkBike: false }], plan.walkToDock.durationMin));
  plan.rides.forEach((r, j) => {
    const dock = st[j + 1];
    const pieces = [
      ...(r.walkBefore ? [{ seg: r.walkBefore, walkBike: true }] : []),
      { seg: r, walkBike: false },
      ...(r.walkAfter ? [{ seg: r.walkAfter, walkBike: true }] : []),
    ];
    legs.push(makeLeg({ kind: "ride", to: dock, toName: dock.name, dockId: dock.id, swap: j < plan.rides.length - 1, ...vias(j + 1) }, pieces, r.durationMin));
  });
  if (plan.walkFromDock.geometry.length > 1)
    legs.push(makeLeg({ kind: "walk", to: destination, toName: destinationName, final: true, ...vias(st.length) }, [{ seg: plan.walkFromDock, walkBike: false }], plan.walkFromDock.durationMin));
  if (legs.length && !legs[legs.length - 1].final) {
    const i = legs.length - 1;
    legs[i] = { ...legs[i], final: true };
  }
  return { legs };
}

/**
 * Replace what is left of a leg with a fresh route from where the rider is (after going off route). `target` points the
 * leg at a different dock (the planned one is full, or the rider needs to dock now); the leg's pass-through points are
 * dropped then. Otherwise `vias` are the pass-through points the new route still goes through.
 */
export function rerouteLeg(trip: Trip, index: number, seg: Segment, target?: { to: LatLng; toName: string; dockId?: string }, vias?: LatLng[]): Trip {
  const old = trip.legs[index];
  if (!old || seg.geometry.length < 2) return trip;
  const { geometry: _g, cum: _c, lengthM: _l, steps: _s, minutes: _m, vias: _v, ...meta } = old;
  const keep = !target && vias?.length ? { vias } : {};
  const leg = makeLeg({ ...meta, ...(target ?? {}), ...keep, rerouted: true }, [{ seg, walkBike: false }], seg.durationMin);
  return { legs: trip.legs.map((l, i) => (i === index ? leg : l)) };
}

// ---------------------------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------------------------
const M_PER_DEG = 111_320;

/** Nearest point on the leg line to `p`, looking only at the part between `lo` and `hi` metres along. */
export function project(leg: Pick<TripLeg, "geometry" | "cum">, p: LatLng, lo = -Infinity, hi = Infinity): { along: number; dist: number; point: LatLng } {
  const g = leg.geometry, cum = leg.cum;
  const kx = M_PER_DEG * Math.cos((p.lat * Math.PI) / 180), ky = M_PER_DEG;
  let best = { along: 0, dist: Infinity, point: { lat: g[0]?.[0] ?? p.lat, lon: g[0]?.[1] ?? p.lon } };
  if (g.length === 1) return { along: 0, dist: haversine(p, best.point), point: best.point };
  for (let i = 0; i < g.length - 1; i++) {
    if (cum[i + 1] < lo || cum[i] > hi) continue;
    const ax = (g[i][1] - p.lon) * kx, ay = (g[i][0] - p.lat) * ky;
    const bx = (g[i + 1][1] - p.lon) * kx, by = (g[i + 1][0] - p.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const x = ax + t * dx, y = ay + t * dy;
    const d = Math.hypot(x, y);
    if (d < best.dist) best = { along: cum[i] + t * (cum[i + 1] - cum[i]), dist: d, point: { lat: g[i][0] + t * (g[i + 1][0] - g[i][0]), lon: g[i][1] + t * (g[i + 1][1] - g[i][1]) } };
  }
  return best;
}

/** The point `along` metres down the leg. */
/** The leg's pass-through points the rider hasn't reached yet (more than 25 m further along than `along`). */
export function viasAhead(leg: TripLeg, along: number): LatLng[] {
  return (leg.vias ?? []).filter((v) => project(leg, v).along > along + 25);
}

export function pointAlong(leg: Pick<TripLeg, "geometry" | "cum">, along: number): LatLng {
  const g = leg.geometry, cum = leg.cum;
  if (!g.length) return { lat: 0, lon: 0 };
  if (along <= 0) return { lat: g[0][0], lon: g[0][1] };
  const end = cum[cum.length - 1];
  if (along >= end) return { lat: g[g.length - 1][0], lon: g[g.length - 1][1] };
  let i = 1;
  while (cum[i] < along) i++;
  const t = (along - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
  return { lat: g[i - 1][0] + (g[i][0] - g[i - 1][0]) * t, lon: g[i - 1][1] + (g[i][1] - g[i - 1][1]) * t };
}

/** Which way the route runs at `along` (compass degrees). */
export function bearingAlong(leg: TripLeg, along: number): number {
  const a = pointAlong(leg, Math.max(0, along - 5)), b = pointAlong(leg, Math.min(leg.lengthM, along + 20));
  return haversine(a, b) < 1 ? 0 : bearingOf(a, b);
}

/** The leg line from `along` to its end (what is left to go). */
export function remainingLine(leg: TripLeg, along: number): [number, number][] {
  const p = pointAlong(leg, along);
  return [[p.lat, p.lon], ...leg.geometry.filter((_, i) => leg.cum[i] > along)];
}

/** The leg line from its start to `along` (already done). */
export function doneLine(leg: TripLeg, along: number): [number, number][] {
  const p = pointAlong(leg, along);
  return [...leg.geometry.filter((_, i) => leg.cum[i] < along), [p.lat, p.lon]];
}

// ---------------------------------------------------------------------------------------------
// Tracking
// ---------------------------------------------------------------------------------------------
export interface Fix extends LatLng {
  accuracy?: number;
  /** m/s */
  speed?: number | null;
  /** Compass degrees of travel, from GPS. */
  heading?: number | null;
  /** ms */
  t: number;
}

export interface NavState {
  leg: number;
  /** Metres along the current leg. */
  along: number;
  /** Distance from the route at the last fix (m). */
  distToRoute: number;
  /** Where the rider is, snapped onto the route when close to it. */
  shown: LatLng | null;
  /** Consecutive fixes off the route. */
  offCount: number;
  offRoute: boolean;
  /** Reached the end of the current leg (a dock: waiting to unlock or dock a bike). */
  arrived: boolean;
  arrivedAt: number | null;
  /** Reached the destination. */
  done: boolean;
  /** When this leg began, and how far along it was then (for the rider's pace). */
  legStartedAt: number;
  legStartAlong: number;
  /** Fixes seen (0 = still waiting for the first). */
  fixes: number;
}

export function startState(now: number, leg = 0): NavState {
  return { leg, along: 0, distToRoute: 0, shown: null, offCount: 0, offRoute: false, arrived: false, arrivedAt: null, done: false, legStartedAt: now, legStartAlong: 0, fixes: 0 };
}

/** How far off the line still counts as on it, given the fix's accuracy. */
export function onRouteTolerance(kind: "walk" | "ride", accuracy?: number): number {
  const base = kind === "ride" ? 30 : 22;
  return base + Math.min(40, Math.max(0, (accuracy ?? 10) - 10) * 0.6);
}
/** Fixes in a row off the line before the rider counts as off route. */
const OFF_FIXES = 3;

/** Move on to leg `i` (the rider unlocked / docked a bike, or is clearly on the next leg). */
export function goToLeg(trip: Trip, s: NavState, i: number, now: number, along = 0): NavState {
  if (i >= trip.legs.length) return { ...s, done: true, arrived: true };
  return { ...s, leg: Math.max(0, i), along, offCount: 0, offRoute: false, arrived: false, arrivedAt: null, done: false, legStartedAt: now, legStartAlong: along };
}

/** Take in one GPS fix. */
export function track(trip: Trip, s: NavState, fix: Fix): NavState {
  if (s.done || !trip.legs.length) return s;
  const leg = trip.legs[s.leg];
  if (!leg) return { ...s, done: true };
  const tol = onRouteTolerance(leg.kind, fix.accuracy);

  // On a later leg already? (GPS missed the dock, the app was in the background, or the rider set off without tapping.)
  for (let j = s.leg + 1; j <= Math.min(s.leg + 2, trip.legs.length - 1); j++) {
    const nl = trip.legs[j];
    const pj = project(nl, fix);
    const need = s.arrived && j === s.leg + 1 ? 30 : 90;
    if (pj.dist <= onRouteTolerance(nl.kind, fix.accuracy) && pj.along >= need && pj.along < nl.lengthM - ARRIVE_M) {
      const moved = goToLeg(trip, s, j, fix.t, pj.along);
      return { ...moved, distToRoute: pj.dist, shown: pj.point, fixes: s.fixes + 1 };
    }
  }

  // Snap onto this leg near where the rider was (so a route that doubles back doesn't jump), else anywhere on it.
  const reach = 250 + Math.max(0, (fix.speed ?? 0) * 20) + Math.min(100, fix.accuracy ?? 0);
  let pr = s.fixes ? project(leg, fix, s.along - 60, s.along + reach) : project(leg, fix);
  if (pr.dist > tol) {
    const anywhere = project(leg, fix);
    if (anywhere.dist < pr.dist - 15) pr = anywhere;
  }
  const on = pr.dist <= tol;
  const offCount = on || s.arrived ? 0 : s.offCount + 1;
  const along = on ? pr.along : s.along;
  const toEnd = haversine(fix, leg.to);
  const arrived = s.arrived || toEnd <= ARRIVE_M || (on && leg.lengthM - along <= 15);
  return {
    ...s,
    along,
    distToRoute: pr.dist,
    shown: on && (fix.accuracy ?? 0) < 60 ? pr.point : { lat: fix.lat, lon: fix.lon },
    offCount,
    offRoute: !arrived && offCount >= OFF_FIXES,
    arrived,
    arrivedAt: arrived ? s.arrivedAt ?? fix.t : null,
    done: arrived && !!leg.final,
    fixes: s.fixes + 1,
  };
}

// ---------------------------------------------------------------------------------------------
// What to show
// ---------------------------------------------------------------------------------------------
export interface NavView {
  leg: TripLeg;
  /** The instruction being followed now (the last one passed). */
  current: NavStep;
  /** The next instruction ahead, and how far to it. */
  next: NavStep | null;
  toNextM: number;
  /** The one after, when it comes soon after the next (a quick left-then-right). */
  then: NavStep | null;
  /** Upcoming instructions on this leg, nearest first. */
  upcoming: NavStep[];
  legLeftM: number;
  legLeftMin: number;
  tripLeftM: number;
  tripLeftMin: number;
  /** Riding left on the current ride leg (null on a walk). */
  rideLeftMin: number | null;
  /** Rider's speed against the plan (1 = as planned, 0.8 = faster). */
  pace: number;
  /** Which way the route runs here. */
  bearing: number;
}

/** Pace against the plan, once there is enough of the leg behind the rider to tell. Clamped to 0.6-1.8. */
export function paceOf(leg: TripLeg, s: NavState, now: number): number {
  const done = s.along - s.legStartAlong;
  if (!leg.lengthM || done < 300) return 1;
  const planned = (leg.minutes * done) / leg.lengthM;
  const took = (now - s.legStartedAt) / 60_000;
  if (planned < 1.5 || took <= 0) return 1;
  return Math.max(0.6, Math.min(1.8, took / planned));
}

export function viewOf(trip: Trip, s: NavState, now: number, swapMinutes = SWAP_MINUTES): NavView | null {
  const leg = trip.legs[s.leg];
  if (!leg) return null;
  const steps = leg.steps;
  let ci = 0;
  for (let i = 0; i < steps.length; i++) if (steps[i].at <= s.along + 8) ci = i;
  if (s.arrived) ci = steps.length - 1;
  const next = s.arrived ? null : steps[ci + 1] ?? null;
  const toNextM = next ? Math.max(0, next.at - s.along) : 0;
  const after = next ? steps[ci + 2] ?? null : null;
  const then = after && next && after.at - next.at <= (leg.kind === "ride" ? 150 : 60) ? after : null;
  const pace = paceOf(leg, s, now);
  const legLeftM = s.arrived ? 0 : Math.max(0, leg.lengthM - s.along);
  const legLeftMin = leg.lengthM ? (leg.minutes * legLeftM / leg.lengthM) * pace : 0;
  let tripLeftM = legLeftM, tripLeftMin = legLeftMin;
  for (let j = s.leg + 1; j < trip.legs.length; j++) { tripLeftM += trip.legs[j].lengthM; tripLeftMin += trip.legs[j].minutes * (trip.legs[j].kind === leg.kind ? pace : 1); }
  for (let j = s.leg; j < trip.legs.length; j++) if (trip.legs[j].swap && !(j === s.leg && s.arrived)) tripLeftMin += swapMinutes;
  return {
    leg, current: steps[ci], next, toNextM, then, upcoming: steps.slice(ci + 1),
    legLeftM, legLeftMin, tripLeftM, tripLeftMin,
    rideLeftMin: leg.kind === "ride" ? legLeftMin : null,
    pace, bearing: bearingAlong(leg, s.along),
  };
}

// ---------------------------------------------------------------------------------------------
// What to say
// ---------------------------------------------------------------------------------------------
/** "600 feet", "a quarter mile", "1.4 miles". */
export function spokenDistance(m: number): string {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.max(50, Math.round(ft / 50) * 50)} feet`;
  const mi = m / 1609.34;
  if (mi < 0.35) return "a quarter mile";
  if (mi < 0.65) return "half a mile";
  if (mi < 0.9) return "three quarters of a mile";
  const r = Math.round(mi * 10) / 10;
  return r === 1 ? "1 mile" : `${r} miles`;
}

const minutesWord = (m: number) => { const n = Math.max(1, Math.round(m)); return `${n} minute${n === 1 ? "" : "s"}`; };

/** Heads-up and at-the-turn distances. */
export const CUE_M = { ride: { far: 180, near: 40 }, walk: { far: 70, near: 15 } } as const;

export interface Cue { key: string; text: string; pattern: number[] }

/** What the rider hears as a leg begins. */
export function legIntro(trip: Trip, i: number): string {
  const leg = trip.legs[i];
  if (!leg) return "";
  const first = leg.steps.find((x) => !isEnd(x.type));
  const how = first ? ` ${first.pre}` : "";
  if (leg.kind === "walk") return leg.final ? `Walk ${minutesWord(leg.minutes)} to ${leg.toName}.${how}` : `Walk ${minutesWord(leg.minutes)} to ${leg.toName} to pick up a bike.${how}`;
  return `Ride ${minutesWord(leg.minutes)} to ${leg.toName}.${how}`;
}

/** What the rider hears on reaching the end of a leg. */
export function arrivalCue(trip: Trip, i: number): string {
  const leg = trip.legs[i];
  if (!leg) return "";
  if (leg.final) return leg.kind === "ride" ? `You've arrived at ${leg.toName}. Dock your bike. Enjoy!` : "You've arrived. Enjoy!";
  if (leg.kind === "walk") return `You're at ${leg.toName}. Unlock a bike, then tap Got a bike.`;
  return leg.swap ? `You've reached ${leg.toName}. Dock your bike here, then rent another for the next ride.` : `You've reached ${leg.toName}. Dock your bike.`;
}

/**
 * The next thing to say, if any: arriving, a new leg, a turn coming up (heads-up at CUE_M.far, again right at it at
 * CUE_M.near). `spoken` holds keys already said; one cue per call, most important first.
 */
export function dueCue(trip: Trip, s: NavState, spoken: ReadonlySet<string>, now: number): Cue | null {
  const leg = trip.legs[s.leg];
  if (!leg || !s.fixes) return null;
  if (s.arrived) {
    const key = `A${s.leg}`;
    return spoken.has(key) ? null : { key, text: arrivalCue(trip, s.leg), pattern: leg.final ? [200, 100, 200, 100, 400] : [300, 120, 300] };
  }
  const intro = `L${s.leg}${leg.rerouted ? "r" : ""}`;
  if (!spoken.has(intro)) return { key: intro, text: leg.rerouted ? `Route updated. ${legIntro(trip, s.leg)}` : legIntro(trip, s.leg), pattern: [120] };
  const v = viewOf(trip, s, now);
  if (!v?.next) return null;
  const idx = leg.steps.indexOf(v.next);
  const th = CUE_M[leg.kind];
  const near = `N${s.leg}:${idx}${leg.rerouted ? "r" : ""}`, far = `F${s.leg}:${idx}${leg.rerouted ? "r" : ""}`;
  const final = isEnd(v.next.type);
  if (isPassive(v.next.type) && !final) return null;
  if (v.toNextM <= th.near && !spoken.has(near) && !final) {
    const then = v.then && !isEnd(v.then.type) ? ` Then ${lowerFirst(v.then.alert)}` : "";
    return { key: near, text: `${v.next.pre}${then}`, pattern: [80, 60, 80] };
  }
  if (v.toNextM <= th.far && v.toNextM > th.near + 20 && !spoken.has(far) && !spoken.has(near)) {
    const what = final ? (leg.kind === "ride" ? `you'll reach ${leg.toName}.` : `you'll arrive at ${leg.toName}.`) : lowerFirst(v.next.alert);
    return { key: far, text: `In ${spokenDistance(v.toNextM)}, ${what}`, pattern: [60] };
  }
  return null;
}

/** Said when the rider asks (or comes back to the app): what to do next, from here. */
export function nowCue(trip: Trip, s: NavState, now: number): string {
  const leg = trip.legs[s.leg];
  if (!leg) return "";
  if (s.done) return arrivalCue(trip, s.leg);
  if (s.arrived) return arrivalCue(trip, s.leg);
  const v = viewOf(trip, s, now);
  if (!v?.next) return legIntro(trip, s.leg);
  if (isEnd(v.next.type)) return `In ${spokenDistance(v.toNextM)}, ${leg.kind === "ride" ? `you'll reach ${leg.toName}.` : `you'll arrive at ${leg.toName}.`}`;
  return `In ${spokenDistance(v.toNextM)}, ${lowerFirst(v.next.alert)}`;
}

/**
 * Free time on the bike against the riding left to the dock. `freeLeftMin` from the bike timer. Positive spare = docks
 * with time to spare; negative = will go over by that much at the current pace.
 */
export function spareMinutes(freeLeftMin: number, rideLeftMin: number): number {
  return freeLeftMin - rideLeftMin;
}
