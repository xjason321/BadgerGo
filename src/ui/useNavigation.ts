import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { haversine } from "../core/geo";
import {
  bearingAlong, buildTrip, dueCue, goToLeg, nowCue, pointAlong, rerouteLeg, startState, track, viasAhead, viewOf,
  type Fix, type NavState, type Trip,
} from "../core/navigation";
import { FallbackProvider, OsrmProvider, ValhallaProvider } from "../core/routing";
import type { LatLng, Plan, RoadPrefs, Station } from "../core/types";
import { primeAudio, speak, vibrate } from "./feedback";
import { createKeepAwake, type AwakeState } from "./keepAwake";

/** Fresh routes for a rider who went off route, at most this often. */
const REROUTE_EVERY_MS = 12_000;
/** Back in the app after at least this long away: say where things stand. */
const RECAP_AFTER_MS = 15_000;

export interface LegChange { from: number; to: number; fromKind: "walk" | "ride" | null; toKind: "walk" | "ride" | null; arrivedAt: number | null; manual: boolean }

interface Options {
  voice: boolean;
  prefs: RoadPrefs;
  /** The rider moved from one leg to another (by tapping, or because GPS put them on the next one). */
  onLegChange?: (c: LegChange) => void;
  /** The current ride now ends at a different dock. */
  onRetarget?: (dock: Station) => void;
}

/**
 * In-app navigation: follows the GPS along the trip, speaks turns, reroutes when the rider leaves the route, and keeps
 * the screen on. Everything is undone by `stop()` (or a different route, or leaving the page).
 */
export function useNavigation(plan: Plan | null, destination: LatLng | null, destinationName: string | undefined, opts: Options) {
  const [active, setActive] = useState(false);
  const [trip, setTrip] = useState<Trip>({ legs: [] });
  const [nav, setNav] = useState<NavState>(() => startState(Date.now()));
  const [fix, setFix] = useState<Fix | null>(null);
  const [error, setError] = useState("");
  const [follow, setFollow] = useState(true);
  const [heading, setHeading] = useState<number | null>(null);
  const [awake, setAwake] = useState<AwakeState>("off");
  const [rerouting, setRerouting] = useState(false);
  const [simulating, setSimulating] = useState(false);

  const tripRef = useRef(trip);
  const navRef = useRef(nav);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const spoken = useRef(new Set<string>());
  const watch = useRef<number | null>(null);
  const sim = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastReroute = useRef(0);
  const reroutingRef = useRef(false);
  const hiddenAt = useRef<number | null>(null);
  const compass = useRef<number | null>(null);
  const stopCompass = useRef<(() => void) | null>(null);
  const lastFix = useRef<Fix | null>(null);
  const awakeRef = useRef<ReturnType<typeof createKeepAwake> | null>(null);
  const planId = useRef<string | null>(null);
  awakeRef.current ??= createKeepAwake(setAwake);

  const commit = (s: NavState) => { navRef.current = s; setNav(s); };
  const say = (text: string, pattern?: number[]) => {
    if (pattern) vibrate(pattern);
    if (optsRef.current.voice) speak(text);
  };

  /** The one heading for the map: the route's own direction while riding along it (steadiest), GPS course when off it, the compass when slow. */
  const publishHeading = (s: NavState, f: Fix | null) => {
    const t = tripRef.current;
    const moving = (f?.speed ?? 0) >= 1.2;
    let h: number | null = null;
    if (moving && !s.offRoute && s.distToRoute < 20 && t.legs[s.leg]) h = bearingAlong(t.legs[s.leg], s.along);
    else if (moving && f?.heading != null && !Number.isNaN(f.heading)) h = f.heading;
    else h = compass.current ?? (f?.heading != null && !Number.isNaN(f.heading) ? f.heading : null);
    if (h != null) setHeading((prev) => (prev == null || Math.abs(((h! - prev + 540) % 360) - 180) > 0.5 ? h : prev));
  };

  const legChanged = (before: NavState, after: NavState, manual: boolean) => {
    if (before.leg === after.leg && !(after.done && !before.done)) return;
    const t = tripRef.current;
    optsRef.current.onLegChange?.({
      from: before.leg, to: after.done ? t.legs.length : after.leg,
      fromKind: t.legs[before.leg]?.kind ?? null, toKind: after.done ? null : t.legs[after.leg]?.kind ?? null,
      arrivedAt: before.arrivedAt, manual,
    });
  };

  const speakDue = (s: NavState, now: number) => {
    const c = dueCue(tripRef.current, s, spoken.current, now);
    if (!c) return;
    spoken.current.add(c.key);
    if (c.key.startsWith("N")) spoken.current.add(c.key.replace(/^N/, "F")); // a turn called out at the corner needs no heads-up after
    say(c.text, c.pattern);
  };

  const reroute = (s: NavState, f: Fix) => {
    const t = tripRef.current;
    const leg = t.legs[s.leg];
    if (!leg || reroutingRef.current || f.t - lastReroute.current < REROUTE_EVERY_MS) return;
    // Right next to the end anyway: no new route needed.
    if (haversine(f, leg.to) < 120) return;
    lastReroute.current = f.t;
    reroutingRef.current = true;
    setRerouting(true);
    say("Rerouting.");
    const provider = new FallbackProvider(new ValhallaProvider(optsRef.current.prefs), new OsrmProvider());
    const ahead = viasAhead(leg, s.along); // pass-through points the rider hasn't reached yet stay on the route
    provider
      .route(leg.kind === "ride" ? "bike" : "walk", f, leg.to, false, undefined, ahead.length ? ahead : undefined)
      .then(([seg]) => {
        if (!seg || navRef.current.leg !== s.leg || tripRef.current !== t) return; // moved on meanwhile
        const nt = rerouteLeg(t, s.leg, seg, undefined, ahead);
        tripRef.current = nt;
        setTrip(nt);
        const fresh = track(nt, { ...navRef.current, along: 0, offCount: 0, offRoute: false, legStartAlong: 0, legStartedAt: f.t, fixes: 0 }, lastFix.current ?? f);
        commit(fresh);
        setError("");
        speakDue(fresh, Date.now());
      })
      .catch(() => setError(`Couldn't get a new route. Head toward ${leg.toName}.`))
      .finally(() => { reroutingRef.current = false; setRerouting(false); });
  };

  const onFix = useCallback((f: Fix) => {
    lastFix.current = f;
    const before = navRef.current;
    const s = track(tripRef.current, before, f);
    commit(s);
    setFix(f);
    setError((e) => (e.startsWith("Couldn't get a new route") && !s.offRoute ? "" : e.startsWith("Can't get your location") ? "" : e));
    publishHeading(s, f);
    legChanged(before, s, false);
    speakDue(s, f.t);
    if (s.offRoute) reroute(s, f);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const stopGps = () => {
    if (watch.current != null) navigator.geolocation?.clearWatch(watch.current);
    watch.current = null;
    if (sim.current) clearInterval(sim.current);
    sim.current = null;
  };
  const startGps = () => {
    stopGps();
    if (!("geolocation" in navigator)) { setError("This device can't share its location."); return; }
    watch.current = navigator.geolocation.watchPosition(
      (p) => onFix({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, speed: p.coords.speed, heading: p.coords.heading, t: Date.now() }),
      (e) => setError(e.code === 1 ? "Location permission is off for this site. Turn it on to navigate." : "Can't get your location right now."),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20_000 },
    );
  };

  const stop = useCallback(() => {
    stopGps();
    stopCompass.current?.();
    stopCompass.current = null;
    compass.current = null;
    awakeRef.current?.disable();
    try { window.speechSynthesis?.cancel(); } catch { /* no speech */ }
    setActive(false); setFix(null); setHeading(null); setSimulating(false); setRerouting(false);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Start (or resume at `leg`). Runs from the Start tap: that tap is what lets the browser speak, ask for the compass and
   * keep the screen on. `with` navigates a plan that isn't on screen yet (resuming a saved ride from its tap).
   */
  const start = useCallback((leg = 0, withPlan?: { plan: Plan; destination: LatLng; destinationName?: string }) => {
    const p = withPlan?.plan ?? plan, d = withPlan?.destination ?? destination;
    if (!p || !d) return;
    const t = buildTrip(p, d, withPlan ? withPlan.destinationName : destinationName);
    planId.current = p.id;
    tripRef.current = t;
    setTrip(t);
    const s0 = startState(Date.now(), Math.min(leg, Math.max(0, t.legs.length - 1)));
    commit(s0);
    spoken.current = new Set();
    lastReroute.current = 0;
    setError(""); setFollow(true); setActive(true);
    primeAudio();
    if (optsRef.current.voice) speak(leg ? "Resuming navigation." : "Starting navigation.");
    // Compass: iOS asks permission (allowed from this tap); Android reports it as "absolute".
    stopCompass.current?.();
    const DOE = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } }).DeviceOrientationEvent;
    const onOri = (e: Event) => {
      const o = e as DeviceOrientationEvent & { webkitCompassHeading?: number };
      const h = typeof o.webkitCompassHeading === "number" ? o.webkitCompassHeading : o.absolute && o.alpha != null ? (360 - o.alpha) % 360 : null;
      if (h == null) return;
      compass.current = h;
      if ((lastFix.current?.speed ?? 0) < 1.2) publishHeading(navRef.current, lastFix.current);
    };
    const listen = () => {
      window.addEventListener("deviceorientationabsolute", onOri);
      window.addEventListener("deviceorientation", onOri);
      stopCompass.current = () => { window.removeEventListener("deviceorientationabsolute", onOri); window.removeEventListener("deviceorientation", onOri); };
    };
    if (DOE?.requestPermission) DOE.requestPermission().then((r) => r === "granted" && listen()).catch(() => {});
    else listen();
    startGps();
    void awakeRef.current?.enable();
  }, [plan, destination?.lat, destination?.lon, destinationName]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The rider tapped "Got a bike" / "Docked": on to the next leg. */
  const advance = useCallback(() => {
    const before = navRef.current;
    const now = Date.now();
    const s = goToLeg(tripRef.current, before, before.leg + 1, now);
    commit(s);
    legChanged(before, s, true);
    if (lastFix.current) { const s2 = track(tripRef.current, s, { ...lastFix.current, t: now }); commit(s2); speakDue(s2, now); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const back = useCallback(() => {
    const before = navRef.current;
    if (before.leg === 0) return;
    const s = goToLeg(tripRef.current, before, before.leg - 1, Date.now());
    commit({ ...s, fixes: before.fixes });
    legChanged(before, s, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Head for a different dock on this leg instead (the planned one is full, or the rider wants to dock now). */
  const retarget = useCallback(async (dock: Station) => {
    const t = tripRef.current, s = navRef.current, f = lastFix.current;
    const leg = t.legs[s.leg];
    if (!leg || leg.kind !== "ride") return;
    const from = f ?? pointAlong(leg, s.along);
    reroutingRef.current = true;
    setRerouting(true);
    try {
      const provider = new FallbackProvider(new ValhallaProvider(optsRef.current.prefs), new OsrmProvider());
      const [seg] = await provider.route("bike", from, dock, false);
      if (!seg) throw new Error("no route");
      const nt = rerouteLeg(t, s.leg, seg, { to: dock, toName: dock.name, dockId: dock.id });
      tripRef.current = nt;
      setTrip(nt);
      const fresh = { ...navRef.current, along: 0, offCount: 0, offRoute: false, arrived: false, arrivedAt: null, legStartAlong: 0, legStartedAt: Date.now() };
      commit(f ? track(nt, { ...fresh, fixes: 0 }, { ...f, t: Date.now() }) : fresh);
      setError("");
      say(`Heading to ${dock.name} instead.`);
      optsRef.current.onRetarget?.(dock);
    } catch {
      setError(`Couldn't route to ${dock.name}.`);
    } finally {
      reroutingRef.current = false;
      setRerouting(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Say what's next now (a tap on the instruction). */
  const sayNow = useCallback(() => {
    primeAudio();
    speak(nowCue(tripRef.current, navRef.current, Date.now()));
  }, []);

  /**
   * Simulate the trip (for trying navigation at a desk): a fake rider moves along each leg at 3x real speed, waits a few
   * seconds at each dock, and the app follows it exactly as it would the GPS.
   */
  const toggleSim = useCallback(() => {
    if (sim.current) { clearInterval(sim.current); sim.current = null; setSimulating(false); startGps(); return; }
    stopGps();
    setSimulating(true);
    let leg = navRef.current.leg, along = navRef.current.along, wait = 0;
    const tick = () => {
      const t = tripRef.current;
      // Follow the app if it moved on (a tap, or a reroute replaced the leg).
      if (navRef.current.leg !== leg) { leg = navRef.current.leg; along = navRef.current.along; }
      const l = t.legs[leg];
      if (!l) { if (sim.current) clearInterval(sim.current); sim.current = null; setSimulating(false); return; }
      if (along >= l.lengthM) {
        if (++wait < 4 || l.final) { const p = pointAlong(l, l.lengthM); onFix({ ...p, accuracy: 6, speed: 0, heading: null, t: Date.now() }); return; }
        wait = 0; leg++; along = 0; return;
      }
      const v = l.kind === "ride" ? 4.5 : 1.4;
      along = Math.min(l.lengthM, along + v * 3);
      const p = pointAlong(l, along);
      onFix({ ...p, accuracy: 6, speed: v, heading: bearingAlong(l, along), t: Date.now() });
    };
    tick();
    sim.current = setInterval(tick, 1000);
  }, [onFix]); // eslint-disable-line react-hooks/exhaustive-deps

  // Back from another app (Google Maps, the BCycle app, a phone call): the screen lock was dropped and the GPS may have
  // paused. Take the lock again, ask for a fresh fix, and say where things stand.
  useEffect(() => {
    if (!active) return;
    const onVis = () => {
      if (document.visibilityState === "hidden") { hiddenAt.current = Date.now(); return; }
      void awakeRef.current?.enable();
      const away = hiddenAt.current ? Date.now() - hiddenAt.current : 0;
      hiddenAt.current = null;
      if (sim.current) return;
      navigator.geolocation?.getCurrentPosition(
        (p) => {
          onFix({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, speed: p.coords.speed, heading: p.coords.heading, t: Date.now() });
          if (away >= RECAP_AFTER_MS && optsRef.current.voice) speak(nowCue(tripRef.current, navRef.current, Date.now()));
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 },
      );
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [active, onFix]);

  // Voice switched off mid-sentence: stop talking.
  useEffect(() => { if (!opts.voice) try { window.speechSynthesis?.cancel(); } catch { /* no speech */ } }, [opts.voice]);
  // A different route (or none) ends navigation.
  useEffect(() => { if (active && plan?.id !== planId.current) stop(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [plan?.id]);
  useEffect(() => () => stop(), [stop]); // leaving the page: GPS, compass, screen lock all let go

  const view = useMemo(() => (active ? viewOf(trip, nav, Date.now()) : null), [active, trip, nav]);
  if (import.meta.env.DEV) (window as unknown as { __nav?: unknown }).__nav = { trip, nav, onFix }; // for testing with a fake GPS

  return {
    active, trip, nav, view, fix, heading, follow, setFollow, error, awake, rerouting, simulating,
    /** Where to draw the rider: on the route when close to it. */
    shown: nav.shown ?? (fix ? { lat: fix.lat, lon: fix.lon } : null),
    start, stop, advance, back, sayNow, toggleSim, retarget,
    done: active && nav.done,
  };
}

export type Navigation = ReturnType<typeof useNavigation>;
