import { haversine } from "./geo";
import type { LatLng } from "./types";

/**
 * One turn-by-turn instruction on a routed segment. Valhalla's own maneuver type numbers are used throughout; OSRM steps
 * and turns worked out from the line itself are mapped onto the same numbers.
 */
export interface Maneuver {
  type: number;
  /** Written instruction ("Turn left onto West Gorham Street."). */
  instruction: string;
  /** Spoken heads-up before the turn ("Turn left onto West Gorham Street."). Distance is added by the app. */
  verbalAlert?: string;
  /** Spoken right at the turn. */
  verbalPre?: string;
  /** The street the maneuver puts you on. */
  street?: string;
  /** Index into the segment's geometry where the maneuver happens. */
  begin: number;
  /** Length of the stretch that follows the maneuver, metres. */
  lengthM: number;
  timeSec: number;
  /** Roundabouts: which exit to take. */
  exit?: number;
}

/** Valhalla maneuver types this app cares about (see Valhalla's DirectionsLeg_Maneuver_Type). */
export const MT = {
  None: 0, Start: 1, StartRight: 2, StartLeft: 3, Destination: 4, DestinationRight: 5, DestinationLeft: 6,
  Becomes: 7, Continue: 8, SlightRight: 9, Right: 10, SharpRight: 11, UturnRight: 12, UturnLeft: 13,
  SharpLeft: 14, Left: 15, SlightLeft: 16, RampStraight: 17, RampRight: 18, RampLeft: 19, ExitRight: 20,
  ExitLeft: 21, StayStraight: 22, StayRight: 23, StayLeft: 24, Merge: 25, RoundaboutEnter: 26,
  RoundaboutExit: 27, FerryEnter: 28, FerryExit: 29, MergeRight: 37, MergeLeft: 38, StepsEnter: 40,
} as const;

export type TurnIcon =
  | "depart" | "arrive" | "straight" | "slight-left" | "left" | "sharp-left" | "uturn"
  | "slight-right" | "right" | "sharp-right" | "roundabout" | "keep-left" | "keep-right" | "merge";

/** Which arrow to draw for a maneuver type. */
export function turnIcon(type: number): TurnIcon {
  switch (type) {
    case MT.Start: case MT.StartLeft: case MT.StartRight: return "depart";
    case MT.Destination: case MT.DestinationLeft: case MT.DestinationRight: return "arrive";
    case MT.SlightRight: return "slight-right";
    case MT.Right: case MT.RampRight: case MT.ExitRight: return "right";
    case MT.SharpRight: return "sharp-right";
    case MT.UturnRight: case MT.UturnLeft: return "uturn";
    case MT.SharpLeft: return "sharp-left";
    case MT.Left: case MT.RampLeft: case MT.ExitLeft: return "left";
    case MT.SlightLeft: return "slight-left";
    case MT.StayRight: return "keep-right";
    case MT.StayLeft: return "keep-left";
    case MT.Merge: case MT.MergeLeft: case MT.MergeRight: return "merge";
    case MT.RoundaboutEnter: case MT.RoundaboutExit: return "roundabout";
    default: return "straight";
  }
}

/** True for maneuvers that are just "keep going" (not worth a spoken heads-up of their own). */
export const isPassive = (type: number) => type === MT.Continue || type === MT.Becomes || type === MT.StayStraight || type === MT.None || type === MT.RampStraight;

// ---------------------------------------------------------------------------------------------
// Valhalla
// ---------------------------------------------------------------------------------------------
interface ValhallaManeuver {
  type?: number;
  instruction?: string;
  verbal_transition_alert_instruction?: string;
  verbal_pre_transition_instruction?: string;
  street_names?: string[];
  begin_shape_index?: number;
  length?: number;
  time?: number;
  roundabout_exit_count?: number;
}

/** Maneuvers from a Valhalla trip leg (lengths in km, as Valhalla sends them by default). */
export function fromValhalla(list: unknown, pointCount: number): Maneuver[] {
  if (!Array.isArray(list)) return [];
  return (list as ValhallaManeuver[])
    .filter((m) => m && typeof m.type === "number" && typeof m.begin_shape_index === "number")
    .map((m): Maneuver => ({
      type: m.type!,
      instruction: String(m.instruction ?? ""),
      ...(m.verbal_transition_alert_instruction ? { verbalAlert: String(m.verbal_transition_alert_instruction) } : {}),
      ...(m.verbal_pre_transition_instruction ? { verbalPre: String(m.verbal_pre_transition_instruction) } : {}),
      ...(m.street_names?.length ? { street: String(m.street_names[0]) } : {}),
      begin: Math.max(0, Math.min(pointCount - 1, m.begin_shape_index!)),
      lengthM: (Number(m.length) || 0) * 1000,
      timeSec: Number(m.time) || 0,
      ...(m.roundabout_exit_count ? { exit: m.roundabout_exit_count } : {}),
    }));
}

// ---------------------------------------------------------------------------------------------
// OSRM
// ---------------------------------------------------------------------------------------------
interface OsrmStep { distance?: number; duration?: number; name?: string; maneuver?: { type?: string; modifier?: string; exit?: number } }

const MOD: Record<string, number> = {
  "uturn": MT.UturnLeft, "sharp right": MT.SharpRight, "right": MT.Right, "slight right": MT.SlightRight,
  "straight": MT.Continue, "slight left": MT.SlightLeft, "left": MT.Left, "sharp left": MT.SharpLeft,
};
const VERB: Record<number, string> = {
  [MT.UturnLeft]: "Make a U-turn", [MT.SharpRight]: "Make a sharp right", [MT.Right]: "Turn right", [MT.SlightRight]: "Bear right",
  [MT.Continue]: "Continue", [MT.SlightLeft]: "Bear left", [MT.Left]: "Turn left", [MT.SharpLeft]: "Make a sharp left",
  [MT.StayLeft]: "Keep left", [MT.StayRight]: "Keep right", [MT.Merge]: "Merge",
};

function osrmType(t: string, mod: string | undefined): number {
  if (t === "depart") return MT.Start;
  if (t === "arrive") return MT.Destination;
  if (t === "roundabout" || t === "rotary" || t === "roundabout turn") return MT.RoundaboutEnter;
  if (t === "exit roundabout" || t === "exit rotary") return MT.RoundaboutExit;
  if (t === "merge") return MT.Merge;
  if (t === "fork") return mod?.includes("left") ? MT.StayLeft : mod?.includes("right") ? MT.StayRight : MT.StayStraight;
  if (t === "new name") return MT.Becomes;
  return MOD[mod ?? "straight"] ?? MT.Continue;
}

/** Maneuvers from OSRM steps, placed on the route line by distance along it (`cum`: metres at each vertex). */
export function fromOsrm(steps: unknown, cum: number[]): Maneuver[] {
  if (!Array.isArray(steps) || !cum.length) return [];
  const out: Maneuver[] = [];
  let along = 0;
  for (const s of steps as OsrmStep[]) {
    const type = osrmType(s.maneuver?.type ?? "", s.maneuver?.modifier);
    let begin = 0;
    while (begin < cum.length - 1 && cum[begin + 1] <= along + 0.5) begin++;
    const name = s.name?.trim() || "";
    const instruction = type === MT.Start ? (name ? `Head out on ${name}.` : "Head out.")
      : type === MT.Destination ? "You have arrived."
      : type === MT.RoundaboutEnter ? `Enter the roundabout${s.maneuver?.exit ? ` and take exit ${s.maneuver.exit}` : ""}${name ? ` onto ${name}` : ""}.`
      : type === MT.Becomes ? (name ? `Continue onto ${name}.` : "Continue.")
      : `${VERB[type] ?? "Continue"}${name ? ` onto ${name}` : ""}.`;
    out.push({ type, instruction, verbalAlert: instruction, ...(name ? { street: name } : {}), begin, lengthM: s.distance ?? 0, timeSec: s.duration ?? 0, ...(s.maneuver?.exit ? { exit: s.maneuver.exit } : {}) });
    along += s.distance ?? 0;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// From the line alone (old saved rides, or a router that sends no steps)
// ---------------------------------------------------------------------------------------------
const rad = (d: number) => (d * Math.PI) / 180;
export function bearingOf(a: LatLng, b: LatLng): number {
  const dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
/** Signed turn from heading a to heading b, -180..180 (positive = right). */
export const turnAngle = (a: number, b: number) => ((b - a + 540) % 360) - 180;

export function cumulativeM(g: [number, number][]): number[] {
  const cum = [0];
  for (let i = 1; i < g.length; i++) cum.push(cum[i - 1] + haversine({ lat: g[i - 1][0], lon: g[i - 1][1] }, { lat: g[i][0], lon: g[i][1] }));
  return cum;
}

/** The vertex index `m` metres before / after vertex i (or the end of the line). */
function vertexAt(cum: number[], i: number, m: number): number {
  let j = i;
  if (m < 0) { while (j > 0 && cum[i] - cum[j] < -m) j--; } else { while (j < cum.length - 1 && cum[j] - cum[i] < m) j++; }
  return j;
}

/** Turns of at least this many degrees become instructions. */
const TURN_DEG = 35;
/** Bends this close together count as one turn. */
const MERGE_M = 25;

/**
 * Turn instructions worked out from the shape of a line: wherever the direction over the 20 m before and after a point
 * differs by at least TURN_DEG. No street names, but enough to steer by.
 */
export function synthesizeManeuvers(g: [number, number][]): Maneuver[] {
  if (g.length < 2) return [];
  const cum = cumulativeM(g);
  const P = (i: number): LatLng => ({ lat: g[i][0], lon: g[i][1] });
  const total = cum[cum.length - 1];
  const turns: { i: number; angle: number }[] = [];
  for (let i = 1; i < g.length - 1; i++) {
    if (cum[i] < 10 || total - cum[i] < 10) continue;
    const a = vertexAt(cum, i, -20), b = vertexAt(cum, i, 20);
    if (a === i || b === i) continue;
    const angle = turnAngle(bearingOf(P(a), P(i)), bearingOf(P(i), P(b)));
    if (Math.abs(angle) < TURN_DEG) continue;
    const last = turns[turns.length - 1];
    if (last && cum[i] - cum[last.i] < MERGE_M) { if (Math.abs(angle) > Math.abs(last.angle)) turns[turns.length - 1] = { i, angle }; continue; }
    turns.push({ i, angle });
  }
  const typeOf = (a: number) => {
    const s = Math.abs(a);
    const right = a > 0;
    if (s >= 150) return MT.UturnLeft;
    if (s >= 115) return right ? MT.SharpRight : MT.SharpLeft;
    if (s >= 55) return right ? MT.Right : MT.Left;
    return right ? MT.SlightRight : MT.SlightLeft;
  };
  const points = [0, ...turns.map((t) => t.i), g.length - 1];
  return points.map((i, n): Maneuver => {
    const type = n === 0 ? MT.Start : n === points.length - 1 ? MT.Destination : typeOf(turns[n - 1].angle);
    const instruction = type === MT.Start ? "Head out along the route." : type === MT.Destination ? "You have arrived." : `${VERB[type] ?? "Continue"}.`;
    const next = points[n + 1] ?? i;
    return { type, instruction, verbalAlert: instruction, begin: i, lengthM: cum[next] - cum[i], timeSec: 0 };
  });
}
