import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BOUNDARY_OSM_ID, MAP_CENTER, SEARCH_VIEWBOX, SYSTEM_ID } from "../config";
import { KINDS } from "../core/bikeways";
import { loadBoundary, type Boundary } from "../core/boundary";
import { geocode, reverseGeocode, suggestPlaces } from "../core/geocode";
import { buildCustomPlan, walkOnlyPlan } from "../core/planner";
import { useNavigation } from "./useNavigation";
import { norm, searchCampus, type CampusPlace } from "../core/campus";
import { effortMinutes, planRoutes, pruneDominated, rankPlans } from "../core/planner";
import { analyzePlan, strictRefiner } from "../core/roads";
import { FallbackProvider, OsrmProvider, ValhallaProvider } from "../core/routing";
import { DEFAULT_PREFS, STUDENT_PLAN, type Place, type Plan, type RoadPrefs, type Station, type ViaPoint } from "../core/types";
import { insertVia, MAX_VIAS, moveVia, removeVia } from "../core/vias";
import { ViaMenu } from "./ViaMenu";
import { BikeIcon, InfoIcon, MoonIcon, PinIcon, SearchIcon, SunIcon, TargetIcon, WalkIcon } from "./icons";
import { MapView } from "./MapView";
import { PlaceMenu } from "./PlaceMenu";
import { NearestDocks } from "./NearestDocks";
import { WeatherChip } from "./WeatherChip";
import { describePlans } from "../core/planNotes";
import { googleDirectUrl } from "../core/navLinks";
import { myBikeStation, startsOnBike } from "../core/myBike";
import { chainFromIds, readShareParam, shareFromPlan, shareUrl, type SharedRoute } from "../core/share";
import { readCues, writeCues } from "../core/cues";
import { ago, loadStations } from "../core/stationCache";
import { clearSession, readSession, saveSession, type Session } from "../core/rideSession";
import { addRecent, readPlaces, rememberable, toStored, writePlaces, type Places } from "../core/savedPlaces";
import { DockMenu } from "./DockMenu";
import { PencilIcon, ShareIcon } from "./icons";
import { AboutDialog } from "./AboutDialog";
import { countsOf } from "../core/endDock";
import { useBikeTimer } from "./useBikeTimer";
import { countUse, useUsageCounts } from "./usage";
import { editChain, type DockAction } from "../core/dockActions";
import { PlanCard } from "./PlanCard";
import { NavigationView } from "./NavigationView";
import { doneLine, pointAlong, remainingLine } from "../core/navigation";
import { MT } from "../core/maneuvers";
import { TerrainPicker } from "./TerrainPicker";

type Target = "origin" | "destination";
type Snap = "peek" | "half" | "full";

/** Bottom-sheet heights on phones (px or fraction of the screen). */
const FORM_PEEK = 44; // px of the start menu left showing when it is pushed down
const sheetPx = (snap: Snap, vh: number) => (snap === "peek" ? 150 : snap === "half" ? Math.round(vh * 0.54) : Math.round(vh * 0.92));
/** 65 -> "1 h 5 min", 35 -> "35 min". */
const hm = (m: number) => {
  const t = Math.max(1, Math.round(m));
  return t < 60 ? `${t} min` : `${Math.floor(t / 60)} h${t % 60 ? ` ${t % 60} min` : ""}`;
};
const SNAPS: Snap[] = ["peek", "half", "full"];
/** At most this many bike routes on screen (after near-duplicates are dropped). */
const MAX_BIKE_OPTIONS = 5;

export function App() {
  const [stations, setStations] = useState<Station[]>([]);
  const [boundary, setBoundary] = useState<Boundary | null>(null);
  const [origin, setOrigin] = useState<Place | null>(null);
  const [destination, setDestination] = useState<Place | null>(null);
  const [text, setText] = useState({ origin: "", destination: "" });
  const [picking, setPicking] = useState<Target | null>(null);
  const [maxRide, setMaxRide] = useState(25);
  const [swapsOn, setSwapsOn] = useState(true);
  /** Already on a BCycle: the first ride starts where you are, with no pick-up dock. */
  const [haveBike, setHaveBike] = useState(false);
  // Minutes still free on the bike you're on (typed as text so the box can be cleared while editing).
  const [leftText, setLeftText] = useState("20");
  const minutesLeft = leftText.trim() !== "" && Number.isFinite(Number(leftText)) ? Math.max(0, Math.min(STUDENT_PLAN.freeMinutes, Math.round(Number(leftText)))) : 20;
  // Without swaps there is just the one ride, so the first-dock limit doesn't apply: the whole free window counts.
  const firstLeft = swapsOn ? minutesLeft : STUDENT_PLAN.freeMinutes;
  const [prefs, setPrefs] = useState<RoadPrefs>(DEFAULT_PREFS);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [selected, setSelected] = useState(0);
  const [editing, setEditing] = useState(false); // editing the docks of the custom route
  const [dockMenu, setDockMenu] = useState<Station | null>(null); // a dock was long-pressed
  const [viaMenu, setViaMenu] = useState<number | null>(null); // a pass-through point on the map was tapped
  const [status, setStatus] = useState<string>("Loading docks…");
  const [busy, setBusy] = useState(false);
  const [backup, setBackup] = useState("");
  const [focus, setFocus] = useState<{ lat: number; lon: number; n: number } | null>(null);
  const [menu, setMenu] = useState<{ lat: number; lon: number; label: string | null } | null>(null);

  const originRef = useRef<Place | null>(null);
  originRef.current = origin;

  // Phone bottom sheet.
  const [snap, setSnap] = useState<Snap>("half");
  const [vh, setVh] = useState(() => window.innerHeight);
  const [dragH, setDragH] = useState<number | null>(null);
  const drag = useRef<{ y: number; h: number; moved: boolean } | null>(null);
  const [formHidden, setFormHidden] = useState(false); // the start menu pushed down so only its handle shows
  const [formDrag, setFormDrag] = useState<number | null>(null);
  useEffect(() => {
    const on = () => setVh(window.innerHeight);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const isPhone = () => window.matchMedia("(max-width: 899px)").matches;
  // Phone form screen: the sheet is only as tall as its content (measured below); route screens keep the drag-to-resize sheet.
  const [fitH, setFitH] = useState(0);
  const panelEl = useRef<HTMLElement>(null);
  // Phone routes screen: the cards sit in a panel that slides up and down, snapping at three heights
  // (0: the title and stats, 1: + the timeline, 2: everything). The rest of the card waits below the screen edge.
  const [detail, setDetail] = useState(0);
  const [levels, setLevels] = useState<number[] | null>(null); // how far down the panel is pushed at each height (px)
  const [slideDrag, setSlideDrag] = useState<number | null>(null); // finger-following offset while dragging
  const touch = useRef<{ x: number; y: number; vert: boolean } | null>(null);
  const sheetH = levels && fitH ? Math.max(120, fitH - levels[detail]) : isPhone() && plans.length === 0 && formHidden ? FORM_PEEK : fitH || (dragH ?? sheetPx(snap, vh));

  // Light / dark theme: remembered, and starts from the phone's own setting.
  const [dark, setDark] = useState(() => {
    try { const v = localStorage.getItem("badgergo-theme"); if (v) return v === "dark"; } catch { /* private mode */ }
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#07170e" : "#0b3b25");
    try { localStorage.setItem("badgergo-theme", dark ? "dark" : "light"); } catch { /* ignore */ }
  }, [dark]);
  const [phone, setPhone] = useState(() => window.matchMedia("(max-width: 899px)").matches);
  useEffect(() => {
    const q = window.matchMedia("(max-width: 899px)");
    const on = () => setPhone(q.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  const fitForm = phone && plans.length === 0;
  const slidingRoutes = phone && plans.length > 0;
  useEffect(() => { if (!fitForm) { setFormHidden(false); setFormDrag(null); } }, [fitForm]);
  const hiddenY = Math.max(0, fitH - FORM_PEEK);
  useLayoutEffect(() => {
    const panel = panelEl.current;
    if (!panel || !slidingRoutes) { setLevels(null); return; }
    const card = (panel.querySelector(".plan.sel") ?? panel.querySelector(".plan")) as HTMLElement | null;
    if (!card) return;
    const c = card.getBoundingClientRect(), pr = panel.getBoundingClientRect();
    const top = c.top - pr.top; // the panel's own transform cancels out of these differences
    const H = panel.offsetHeight;
    const at = (sel: string, extra: number) => {
      const el = card.querySelector(sel) as HTMLElement | null;
      return el ? el.getBoundingClientRect().bottom - c.top + extra : c.height;
    };
    const full = c.height + 14;
    const shown = card.classList.contains("edit-card") ? [at(".stats", 18), full, full] : [at(".stats", 64), at(".tl", 64), full];
    setLevels(shown.map((v, i) => (i === 2 ? 0 : Math.max(0, Math.round(H - (top + v + 14))))));
  }, [slidingRoutes, plans, selected, fitH]);
  useEffect(() => {
    const el = panelEl.current;
    if (!el || !phone) { setFitH(0); return; }
    const ro = new ResizeObserver(() => setFitH(el.offsetHeight));
    ro.observe(el);
    setFitH(el.offsetHeight);
    return () => ro.disconnect();
  }, [phone]);
  const [advanced, setAdvanced] = useState(false);
  const [about, setAbout] = useState(false);
  const infoBtn = (cls: string) => (
    <button className={`theme-btn info-btn ${cls}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => setAbout(true)} title="About & attributions" aria-label="About and attributions">
      <InfoIcon size={20} />
    </button>
  );
  const themeBtn = (cls: string) => (
    <button
      className={`theme-btn ${cls}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => setDark((d) => !d)}
      title={dark ? "Switch to light mode" : "Switch to dark mode"}
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
    >
      {dark ? <SunIcon size={20} /> : <MoonIcon size={20} />}
    </button>
  );

  // What the current routes were computed from: Find routes stays off until one of these changes.
  const sigOf = (o: Place | null, d: Place | null) =>
    JSON.stringify([o && [o.lat, o.lon], d && [d.lat, d.lon], swapsOn, swapsOn ? maxRide : 0, haveBike, haveBike ? firstLeft : 0, prefs]);
  const [doneSig, setDoneSig] = useState("");
  useEffect(() => { if (strip.current) strip.current.scrollLeft = 0; }, [plans]);
  // Every route search (and anything that throws its results away) takes a new number. A search that finishes after a
  // newer one started is stale: it must not put its routes, status or busy flag on screen.
  const searchGen = useRef(0);
  const newSearch = () => { const g = ++searchGen.current; return () => g !== searchGen.current; };
  /** Drop whatever search is running (its results would be for something the rider has left). */
  const cancelSearch = () => { newSearch(); setBusy(false); };
  const goBack = () => { cancelSearch(); setEditing(false); setPlans([]); setSelected(0); setBackup(""); setStatus(""); };
  // On phones the route cards sit in a sideways, snapping strip: swiping to a card selects it, tapping a card scrolls it into view.
  const strip = useRef<HTMLUListElement>(null);
  const cardAt = (i: number) => strip.current?.children[i] as HTMLElement | undefined;
  const progUntil = useRef(0); // ignore scroll events while we scroll a card into place ourselves
  const onStripScroll = () => {
    const el = strip.current;
    if (!el || !el.children.length) return;
    if (!isPhone()) {
      // Laptops: the card nearest the middle of the strip is the chosen one.
      if (Date.now() < progUntil.current) return;
      const mid = el.scrollLeft + el.clientWidth / 2;
      let best = 0, bestD = Infinity;
      Array.from(el.children).forEach((c, i) => {
        const h = c as HTMLElement;
        const d = Math.abs(h.offsetLeft + h.offsetWidth / 2 - mid);
        if (d < bestD) { bestD = d; best = i; }
      });
      setSelected((cur) => (cur === best ? cur : best));
      return;
    }
    const first = el.children[0] as HTMLElement;
    const stride = first.offsetWidth + 12;
    const i = Math.max(0, Math.min(el.children.length - 1, Math.round(el.scrollLeft / stride)));
    setSelected((cur) => (cur === i ? cur : i));
  };
  const selectCard = (i: number) => {
    setSelected(i);
    // Scroll only the strip sideways. scrollIntoView also scrolls the page/panel vertically, which left the sheet
    // offset and made every later drag of it jump.
    const el = strip.current, card = cardAt(i);
    if (!el || !card) return;
    if (isPhone()) {
      el.scrollTo({ left: card.offsetLeft - parseFloat(getComputedStyle(el).scrollPaddingLeft || "0"), behavior: "smooth" });
      setDetail(2); // show the whole card, buttons included
    } else {
      progUntil.current = Date.now() + 700;
      el.scrollTo({ left: card.offsetLeft - (el.clientWidth - card.offsetWidth) / 2, behavior: "smooth" });
    }
  };
  // Laptops: drag the strip sideways with the mouse; on release it snaps to the nearest card.
  const stripDrag = useRef<{ x: number; last: number; left: number; moved: boolean; id: number; from: number } | null>(null);
  const justDragged = useRef(false);
  const onStripDown = (e: React.PointerEvent<HTMLUListElement>) => {
    if (phone || e.pointerType !== "mouse" || e.button !== 0) return;
    if ((e.target as Element).closest(".edit-card")) return; // the editor handles its own drags; the strip must not steal the pointer
    stripDrag.current = { x: e.clientX, last: e.clientX, left: e.currentTarget.scrollLeft, moved: false, id: e.pointerId, from: selected };
  };
  const onStripMove = (e: React.PointerEvent<HTMLUListElement>) => {
    const d = stripDrag.current, el = strip.current;
    if (!d || !el) return;
    d.last = e.clientX;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.x) < 4) return;
      d.moved = true;
      progUntil.current = Number.MAX_SAFE_INTEGER; // no selection changes mid-drag: that was the jitter
      el.setPointerCapture(d.id);
      el.style.scrollSnapType = "none";
      el.style.cursor = "grabbing";
    }
    el.scrollLeft = d.left - (e.clientX - d.x);
  };
  const onStripUp = () => {
    const d = stripDrag.current, el = strip.current;
    stripDrag.current = null;
    if (!d?.moved || !el) return;
    justDragged.current = true;
    setTimeout(() => (justDragged.current = false), 0);
    // Any real drag moves one card in the direction it was dragged, however short; a long drag lands on the nearest card.
    const dx = d.x - d.last;
    const mid = el.scrollLeft + el.clientWidth / 2;
    let best = 0, bestD = Infinity;
    Array.from(el.children).forEach((c, i) => {
      const h = c as HTMLElement;
      const dist = Math.abs(h.offsetLeft + h.offsetWidth / 2 - mid);
      if (dist < bestD) { bestD = dist; best = i; }
    });
    let target = best;
    if (best === d.from && Math.abs(dx) >= 4) target = d.from + (dx > 0 ? 1 : -1);
    target = Math.max(0, Math.min(el.children.length - 1, target));
    el.style.scrollSnapType = "";
    el.style.cursor = "";
    progUntil.current = 0;
    selectCard(target);
  };
  const step = (d: number) => selectCard(Math.max(0, Math.min(plans.length - 1, selected + d)));
  const stepRef = useRef(step);
  stepRef.current = step;
  // Laptops: scroll wheel and arrow keys move one card at a time.
  useEffect(() => {
    const el = strip.current;
    if (!el || phone || !plans.length) return;
    let last = 0;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // sideways trackpad swipes scroll natively
      e.preventDefault();
      const now = Date.now();
      if (now - last < 280 || Math.abs(e.deltaY) < 4) return;
      last = now;
      stepRef.current(e.deltaY > 0 ? 1 : -1);
    };
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if ((t instanceof Element && t.closest("input, textarea, select, [contenteditable]")) || document.querySelector(".app.riding")) return;
      if (e.key === "ArrowRight") { e.preventDefault(); stepRef.current(1); }
      if (e.key === "ArrowLeft") { e.preventDefault(); stepRef.current(-1); }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey);
    return () => { el.removeEventListener("wheel", onWheel); window.removeEventListener("keydown", onKey); };
  }, [phone, plans.length]);
  const onGrabDown = (e: React.PointerEvent) => {
    if (!isPhone()) return; // the side panel on a laptop doesn't resize
    if (fitForm) { // the start menu: drag it down out of the way, drag or tap the handle to bring it back
      if ((e.target as Element).closest("button")) return;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, h: 0, moved: false };
      return;
    }
    if (fitH) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, h: sheetPx(snap, vh), moved: false };
  };
  const onGrabMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (Math.abs(e.clientY - d.y) > 6) d.moved = true;
    if (fitForm) {
      if (d.moved) setFormDrag(Math.max(0, Math.min(hiddenY, (formHidden ? hiddenY : 0) + e.clientY - d.y)));
      return;
    }
    if (d.moved) setDragH(Math.min(sheetPx("full", vh), Math.max(110, d.h - (e.clientY - d.y))));
  };
  const onGrabUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (fitForm) {
      if (!d.moved) { if (formHidden) setFormHidden(false); } // a tap on the peeking handle brings the menu back
      else if (formDrag != null) setFormHidden(formDrag > hiddenY * 0.35);
      setFormDrag(null);
      return;
    }
    if (!d.moved) {
      setSnap(snap === "peek" ? "half" : snap === "half" ? "full" : "half"); // a tap steps through the sizes
    } else if (dragH != null) {
      setSnap(SNAPS.reduce((best, s) => (Math.abs(sheetPx(s, vh) - dragH) < Math.abs(sheetPx(best, vh) - dragH) ? s : best), "half" as Snap));
    }
    setDragH(null);
  };

  const REFRESH_MS = 60_000;
  const [loadedAt, setLoadedAt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t); }, []);
  const canRefresh = !refreshing && loadedAt > 0 && now - loadedAt >= REFRESH_MS;
  /** Set when there's no signal and the docks shown are the last ones we saw (when they were saved). */
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const loadDocks = async () => { const r = await loadStations(SYSTEM_ID); setCachedAt(r.cachedAt ?? null); return r.stations; };
  /** Re-download the BCycle bike and dock counts. At most once a minute. */
  const refreshStations = async () => {
    if (refreshing || Date.now() - loadedAt < REFRESH_MS) return;
    setRefreshing(true);
    try {
      setStations(await loadDocks());
      setLoadedAt(Date.now());
    } catch (e) { setStatus(`Couldn't refresh docks: ${(e as Error).message}`); } finally { setRefreshing(false); }
  };

  useEffect(() => {
    loadDocks()
      .then((s) => {
        setStations(s);
        setLoadedAt(Date.now());
        setStatus((cur) => (cur === "Loading docks…" ? `${s.length} docks loaded. Search, long-press the map, or use your location.` : cur));
      })
      .catch((e) => setStatus(`Couldn't load docks: ${e.message}`));
    locate(true); // ask for the location straight away
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = (t: Target, p: Place) => (t === "origin" ? setOrigin(p) : setDestination(p));

  const [sugg, setSugg] = useState<{ t: Target; items: CampusPlace[] } | null>(null);
  /** The last places searched, kept on this device. */
  const [mine, setMine] = useState<Places>(() => readPlaces());
  const updateMine = (f: (p: Places) => Places) => setMine((cur) => { const next = f(cur); writePlaces(next); return next; });
  /** With an empty box, offer the recent searches. */
  const showMine = (t: Target) => {
    const items: CampusPlace[] = [
      ...mine.recents.map((m) => ({ name: m.name, lat: m.lat, lon: m.lon, address: "Recent search", kind: "n" as const })),
    ];
    setSugg(items.length ? { t, items } : null);
  };
  /** A start or end was just chosen: if the other one is set too, find routes right away. */
  const autoGo = (t: Target, p: Place) => {
    if (!stations.length) return;
    if (t === "destination" && origin) go(origin, p);
    else if (t === "origin" && destination) go(p, destination);
  };
  // Anything-in-Madison suggestions (restaurants, shops, addresses) are added under the campus matches while you type.
  const suggReq = useRef(0);
  const suggTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onType = (t: Target, value: string) => {
    const campus = searchCampus(value, 4);
    setSugg(campus.length ? { t, items: campus } : null);
    clearTimeout(suggTimer.current);
    const id = ++suggReq.current;
    if (value.trim().length < 3) return;
    suggTimer.current = setTimeout(async () => {
      try {
        const found = await suggestPlaces(value.trim(), SEARCH_VIEWBOX, { limit: 6 });
        if (id !== suggReq.current) return; // typed something newer meanwhile
        const have = new Set(campus.map((c) => norm(c.name)));
        const extra: CampusPlace[] = found
          .filter((f) => !have.has(norm(f.name)))
          .map((f) => ({ name: f.name, lat: f.lat, lon: f.lon, address: f.address || "Madison area", kind: "n" as const }));
        const items = [...campus, ...extra].slice(0, 8);
        setSugg(items.length ? { t, items } : null);
      } catch { /* keep the campus matches */ }
    }, 280);
  };
  const pickCampus = (t: Target, c: CampusPlace) => {
    clearTimeout(suggTimer.current);
    suggReq.current++; // drop any suggestions still on their way
    set(t, { lat: c.lat, lon: c.lon, label: c.name });
    autoGo(t, { lat: c.lat, lon: c.lon, label: c.name });
    setText((x) => ({ ...x, [t]: c.name }));
    setFocus({ lat: c.lat, lon: c.lon, n: Date.now() });
    setPicking(null);
    setSugg(null);
  };

  const search = async (t: Target) => {
    if (!text[t].trim()) return;
    const [best] = searchCampus(text[t], 1);
    if (best) { pickCampus(t, best); return; }
    setBusy(true);
    let chosen: Place | null = null;
    try {
      const [hit] = await geocode(text[t], { viewbox: SEARCH_VIEWBOX, limit: 1 });
      if (!hit) { setStatus(`No match for "${text[t]}"`); return; }
      set(t, hit);
      chosen = hit;
      setText((x) => ({ ...x, [t]: hit.label.split(",").slice(0, 2).join(",") }));
      setFocus({ lat: hit.lat, lon: hit.lon, n: Date.now() });
      setPicking(null);
    } catch (e) { setStatus((e as Error).message); } finally { setBusy(false); }
    // After the search's own busy flag is cleared, so it can't switch off the one Find routes sets.
    if (chosen) autoGo(t, chosen);
  };

  /**
   * Ask the browser for the user's location and use it as the start. `auto` is the call made on
   * page load: it shows the permission prompt right away, or, if permission was already given,
   * just sets the start. It never overwrites a start the user has already chosen, and it fails quietly.
   */
  const locate = (auto: boolean) => {
    if (!("geolocation" in navigator)) {
      if (!auto) setStatus("This browser doesn't support geolocation.");
      return;
    }
    if (!auto) { setBusy(true); setStatus("Finding your location…"); }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (auto && originRef.current) return; // they picked a start while we were waiting
        const { latitude: lat, longitude: lon } = pos.coords;
        set("origin", { lat, lon, label: "My location" });
        setText((x) => ({ ...x, origin: "My location" }));
        setFocus({ lat, lon, n: Date.now() });
        setBusy(false);
        setStatus("Where do you want to go?");
        if (!auto) autoGo("origin", { lat, lon, label: "My location" });
      },
      (err) => {
        setBusy(false);
        if (err.code === err.PERMISSION_DENIED) {
          setStatus("Location is off. Search or long-press the map to choose a start, or allow location in your browser's site settings.");
        } else if (!auto) {
          setStatus(`Couldn't get your location (${err.message}).`);
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  };
  const useMyLocation = () => locate(false);

  const place = (t: Target, lat: number, lon: number, name?: string | null) => {
    const label = name || `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    set(t, { lat, lon, label });
    setText((x) => ({ ...x, [t]: label }));
  };

  const onMapClick = (lat: number, lon: number) => {
    if (!picking) return;
    place(picking, lat, lon);
    autoGo(picking, { lat, lon, label: `${lat.toFixed(5)}, ${lon.toFixed(5)}` });
    setPicking(picking === "origin" ? "destination" : null);
  };

  /** A start/end marker was dragged (desktop). Move it, then fill in a nicer name when the lookup returns. */
  const moveReq = useRef({ origin: 0, destination: 0 });
  const onMovePoint = async (t: Target, lat: number, lon: number) => {
    const id = ++moveReq.current[t];
    place(t, lat, lon);
    const moved: Place = { lat, lon, label: `${lat.toFixed(5)}, ${lon.toFixed(5)}` };
    const other = t === "origin" ? destination : origin;
    if (other) go(t === "origin" ? moved : other, t === "origin" ? other : moved); // both ends set: re-run Find routes
    else setStatus(`${t === "origin" ? "Start" : "End"} moved.`);
    const name = await reverseGeocode(lat, lon).catch(() => null);
    if (name && id === moveReq.current[t]) place(t, lat, lon, name); // dragged again meanwhile: this name is for the old spot
  };

  const onLongPress = (lat: number, lon: number) => {
    setMenu({ lat, lon, label: null });
    reverseGeocode(lat, lon)
      .then((name) => setMenu((m) => (m && m.lat === lat && m.lon === lon ? { ...m, label: name } : m)))
      .catch(() => {});
  };

  const go = async (from: Place | null = origin, to: Place | null = destination) => {
    if (!from || !to) return;
    const [origin, destination] = [from, to]; // an explicit pair wins over state that hasn't updated yet
    const stale = newSearch();
    setBusy(true); setEditing(false); setPlans([]); setSelected(0); setBackup(""); setStatus("Finding routes…");
    updateMine((m) => [from, to].filter(rememberable).reduce((acc, pl) => addRecent(acc, toStored(pl)), m));
    const provider = new FallbackProvider(new ValhallaProvider(prefs), new OsrmProvider());
    // Without swaps there is one ride, so the only limit that matters is the free ride time.
    const limit = swapsOn ? maxRide : STUDENT_PLAN.freeMinutes;
    try {
      // Walking straight there is always offered. It uses plain walking directions, no terrain or time preferences.
      const walking = Promise.race([provider.route("walk", origin, destination, false), new Promise<never>((_, no) => setTimeout(() => no(new Error("walk timed out")), 10000))]).then(([w]) => (w ? walkOnlyPlan(w) : null)).catch(() => null);
      let found: Plan[] = [];
      let planError: Error | null = null;
      try {
        found = await planRoutes(origin, destination, stations, provider, {
          maxRideMinutes: limit,
          maxSwaps: swapsOn ? Infinity : 0,
          startWithBike: haveBike,
          startMinutesLeft: firstLeft,
          refineRide: prefs.strict && prefs.traffic < KINDS.length - 1 ? strictRefiner(provider, prefs.traffic) : undefined,
          onProgress: (what) => { if (!stale()) setStatus(what); },
        });
      } catch (e) { planError = e as Error; }
      if (stale()) return;
      setStatus("Checking road types…");
      // Road types for every route (they decide the ranking and color the map). Best effort.
      const withRoads = await Promise.all(
        found.map(async (p) => {
          try { return { ...p, roads: await analyzePlan(p) }; } catch { return p; }
        }),
      );
      // Rank, then drop routes another one beats on every count, so each card is a real choice.
      const bikeRanked = rankPlans(pruneDominated(rankPlans(withRoads, prefs.traffic)).slice(0, MAX_BIKE_OPTIONS), prefs.traffic);
      const walkPlan = await walking;
      if (stale()) return;
      if (!bikeRanked.length && !walkPlan) throw planError ?? new Error("No routes found");
      // Walking goes first (as "Recommended") when it's at least as fast as the best bike route; otherwise it's the last option.
      // Compared on effort: renting, docking and any swaps take time and hassle the bike's trip time leaves out.
      const walkFirst = !!walkPlan && (!bikeRanked.length || walkPlan.totalMinutes <= effortMinutes(bikeRanked[0]));
      const bikes = walkFirst
        ? bikeRanked.map((p, i) => ({ ...p, label: `Option ${i + 2} · ${p.label.split(" · ")[1] ?? ""}` }))
        : bikeRanked;
      const ranked = !walkPlan ? bikeRanked : walkFirst ? [walkPlan, ...bikes] : [...bikes, walkPlan];
      countUse("route_search");
      setPlans(ranked); setSelected(0); setDoneSig(sigOf(origin, destination)); setBackup(provider.fellBack ? provider.reason || "unavailable" : "");
      if (isPhone()) setSnap("half");
      const ok = bikeRanked.filter((x) => x.withinLimit).length;
      const walkNote = walkPlan && !walkFirst ? ` Walking directly would take ${hm(walkPlan.totalMinutes)}.` : "";
      setStatus(
        (!bikeRanked.length
          ? `No bike route found${planError ? `: ${planError.message.replace(/[.\s]+$/, "")}` : ""}. Showing the walk.`
          : walkFirst
            ? `Walking directly (${hm(walkPlan!.totalMinutes)}) is as fast as any bike route.`
            : ok
              ? `${ok} of ${bikeRanked.length} bike routes keep every ride within ${limit} min.`
              : `No bike route keeps every ride within ${limit} min${swapsOn ? "" : " (try enabling swaps)"}; showing the cheapest.`) + (walkFirst ? "" : walkNote),
      );
    } catch (e) { if (!stale()) setStatus((e as Error).message); } finally { if (!stale()) setBusy(false); }
  };

  // ---- Sharing: send the exact route as a link; opening one shows just that route ----
  const [toast, setToast] = useState("");
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const say = (m: string) => { setToast(m); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(""), 3000); };
  const [shared] = useState<SharedRoute | null>(() => readShareParam(window.location.search));
  const openedShare = useRef(false);
  const openShared = async (r: SharedRoute) => {
    const provider = new FallbackProvider(new ValhallaProvider(r.prefs), new OsrmProvider());
    const stale = newSearch();
    countUse("shared_open");
    setOrigin(r.origin); setDestination(r.destination);
    setText({ origin: r.origin.label, destination: r.destination.label });
    setPrefs(r.prefs); setSwapsOn(r.swapsOn); setMaxRide(r.maxRide);
    setHaveBike(r.bikeLeft != null); if (r.bikeLeft != null) setLeftText(String(r.bikeLeft));
    setBusy(true); setPlans([]); setStatus("Opening the shared route…");
    try {
      let np: Plan;
      if (r.walkOnly) {
        const [w] = await provider.route("walk", r.origin, r.destination, false);
        if (!w) throw new Error("no walking route");
        np = walkOnlyPlan(w);
      } else {
        const docks = chainFromIds(r.stationIds, stations);
        if (!docks) { if (!stale()) setStatus("A dock on that shared route isn't available any more. Search this trip to get fresh routes."); return; }
        const chain = r.bikeLeft != null ? [myBikeStation(r.origin), ...docks] : docks;
        const refine = r.prefs.strict && r.prefs.traffic < KINDS.length - 1 ? strictRefiner(provider, r.prefs.traffic) : undefined;
        np = await buildCustomPlan(r.origin, r.destination, chain, provider, { maxRideMinutes: r.swapsOn ? r.maxRide : STUDENT_PLAN.freeMinutes, startMinutesLeft: r.bikeLeft ?? undefined, refineRide: refine }, r.vias ?? []);
        const swaps = docks.length - (r.bikeLeft != null ? 1 : 2);
        np = { ...np, id: "shared", label: `Shared route · ${swaps <= 0 ? "Direct" : swaps === 1 ? "1 swap" : `${swaps} swaps`}` };
        try { np = { ...np, roads: await analyzePlan(np) }; } catch { /* road types are a bonus */ }
      }
      if (stale()) return; // they searched for something else meanwhile
      setPlans([np]); setSelected(0); setDetail(0); setDoneSig(""); setStatus("");
      if (isPhone()) setSnap("half");
    } catch (e) {
      if (!stale()) setStatus(`Couldn't open that shared route (${(e as Error).message}). Search this trip to get routes.`);
    } finally { if (!stale()) setBusy(false); }
  };
  useEffect(() => {
    if (!shared || openedShare.current) return;
    if (!stations.length) return; // wait for the docks: the route is rebuilt from them
    openedShare.current = true;
    try { window.history.replaceState(null, "", window.location.pathname); } catch { /* ignore */ }
    openShared(shared);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared, stations]);
  const shareRoute = async () => {
    if (!plan || !origin || !destination) return;
    countUse("share");
    const link = shareUrl(window.location.origin + window.location.pathname, shareFromPlan(plan, { origin, destination, swapsOn, maxRide, prefs }));
    const title = `Bike route to ${destination.label.split(",")[0]}`;
    try {
      if (navigator.share) { await navigator.share({ title, text: `${title} on BadgerGo`, url: link }); return; }
    } catch (e) {
      if ((e as Error).name === "AbortError") return; // they closed the share sheet
    }
    try { await navigator.clipboard.writeText(link); say("Link copied. Paste it to share this route."); }
    catch { window.prompt("Copy this link to share the route:", link); }
  };

  const plan = plans[selected] ?? null;
  const blurbs = useMemo(() => describePlans(plans, { showCost: swapsOn }), [plans, swapsOn]);
  const destName = destination?.label.split(",")[0];
  const [cues, setCues] = useState(() => readCues());
  // The timer needs the navigation (to know when a bike is unlocked or docked) and the navigation needs the timer
  // (to start and stop it), so the leg-change handler reaches the timer through a ref.
  const timerRef = useRef<ReturnType<typeof useBikeTimer> | null>(null);
  const ride = useNavigation(plan, destination, destName, {
    voice: cues,
    prefs,
    onLegChange: (c) => {
      const t = timerRef.current;
      if (!t) return;
      // Leaving a ride leg means the bike was docked; starting one means a bike was unlocked. Moved on by GPS rather than
      // a tap: count the free time from when the rider reached the dock (they unlocked it some time after that).
      if (c.fromKind === "ride" && c.to > c.from && t.running) t.stop();
      if (c.toKind === "ride" && c.to > c.from) {
        const used = !c.manual && c.arrivedAt ? Math.min(5, Math.max(0, (Date.now() - c.arrivedAt) / 60_000)) : 0;
        t.start(used, !c.manual);
      }
    },
  });
  /** While navigating, keep dock counts fresh so "dock is full" warnings are current. */
  useEffect(() => {
    if (!ride.active) return;
    const t = setInterval(() => {
      loadDocks().then((s) => { setStations(s); setLoadedAt(Date.now()); }).catch(() => {});
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [ride.active]);

  // The dock the current ride ends at: its open docks and bikes go in the timer's notifications.
  const endDock = useMemo(() => {
    if (!ride.active) return null;
    const leg = ride.trip.legs.slice(ride.nav.leg).find((l) => l.kind === "ride" && l.dockId);
    const st = leg?.dockId ? stations.find((x) => x.id === leg.dockId) : undefined;
    return st ? { id: st.id, name: st.name, ...countsOf(st) } : null;
  }, [ride.active, ride.trip, ride.nav.leg, stations]);
  const timer = useBikeTimer(endDock);
  timerRef.current = timer;
  useUsageCounts();
  // "I've docked" on a timer notification: the service worker has stopped the pushes; clear the timer here too.
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.has("stopTimer")) { timer.stop(); q.delete("stopTimer"); history.replaceState(null, "", location.pathname + (q.size ? `?${q}` : "") + location.hash); }
    const on = (e: MessageEvent) => { if (e.data?.type === "timer-stop") timer.stop(); };
    navigator.serviceWorker?.addEventListener("message", on);
    return () => navigator.serviceWorker?.removeEventListener("message", on);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [navTop, setNavTop] = useState(0); // height of the turn banner
  const [dockH, setDockH] = useState(0); // height of the navigation panel
  const onNavHeights = useCallback((t: number, b: number) => { setNavTop(t); setDockH(b); }, []);
  const [legFocus, setLegFocus] = useState(0);
  const allowSim = useMemo(() => import.meta.env.DEV || new URLSearchParams(location.search).has("sim"), []);
  const startRide = () => {
    countUse("ride_start");
    ride.start(); setSnap("peek");
    // Already on a bike: its clock is running, so start the timer with the minutes you've already used.
    if (plan && startsOnBike(plan) && plan.startMinutesLeft != null) timer.start(STUDENT_PLAN.freeMinutes - plan.startMinutesLeft);
  };

  // ---- Resume: a trip in progress survives the page being closed or reloaded (switching apps can do that on a phone) ----
  const [resume, setResume] = useState<Session | null>(() => readSession());
  const wasRiding = useRef(false);
  useEffect(() => {
    if (ride.active && plan && origin && destination) saveSession({ plan, origin, destination, index: ride.nav.leg, savedAt: Date.now() });
    else if (wasRiding.current) clearSession(); // the trip ended: forget it
    wasRiding.current = ride.active;
  }, [ride.active, ride.nav.leg, plan?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const resumeRide = () => {
    if (!resume) return;
    cancelSearch();
    setOrigin(resume.origin); setDestination(resume.destination);
    setText({ origin: resume.origin.label, destination: resume.destination.label });
    setPlans([resume.plan]); setSelected(0); setDoneSig(sigOf(resume.origin, resume.destination));
    // Started right here, from the tap, so the browser lets it speak and keep the screen on.
    ride.start(resume.index, { plan: resume.plan, destination: resume.destination, destinationName: resume.destination.label.split(",")[0] });
    setSnap("peek"); setResume(null);
  };
  const dismissResume = () => { clearSession(); setResume(null); };

  // ---- Custom route: the rider picks the docks (pencil on a card, or a dock's popup / long-press menu on the map) ----
  const bikePlan = plan && !plan.walkOnly ? plan : null;
  const chainIds = bikePlan && !startsOnBike(bikePlan) ? bikePlan.stations.map((s) => s.id) : null; // no dock editing when you start on your own bike
  /** Rebuild the custom route from these docks and pass-through points (by default the ones the route on screen has). */
  const rebuildCustom = async (chain: Station[], vias: ViaPoint[] = bikePlan?.vias ?? []) => {
    if (!origin || !destination) return;
    const stale = newSearch();
    setBusy(true);
    setStatus("Updating your route…");
    try {
      const provider = new FallbackProvider(new ValhallaProvider(prefs), new OsrmProvider());
      let np = await buildCustomPlan(origin, destination, chain, provider, { maxRideMinutes: swapsOn ? maxRide : STUDENT_PLAN.freeMinutes, startMinutesLeft: firstLeft }, vias);
      try { np = { ...np, roads: await analyzePlan(np) }; } catch { /* road types are a bonus */ }
      if (stale()) return;
      setPlans((prev) => [np, ...prev.filter((p) => p.id !== "custom")]);
      setSelected(0);
      setDetail(0);
      setStatus("");
    } catch (e) {
      if (!stale()) setStatus(`Couldn't build that route (${(e as Error).message}). Try different docks${vias.length ? " or pass-through points" : ""}.`);
    } finally {
      if (!stale()) setBusy(false);
    }
  };
  const startEdit = (p: Plan) => {
    countUse("edit_route");
    const swaps = p.stations.length - 2;
    const kind = swaps === 0 ? "Direct" : swaps === 1 ? "1 swap" : `${swaps} swaps`;
    const cp: Plan = p.id === "custom" ? p : { ...p, id: "custom", label: `Custom route · ${kind}`, directRideMinutes: null, detourMinutes: 0 };
    setPlans((prev) => [cp, ...prev.filter((x) => x.id !== "custom")]);
    setSelected(0);
    setDetail(1); // the editor opens fully; drag it down to peek at the map
    setEditing(true);
  };
  const discardCustom = () => { setEditing(false); setPlans((prev) => prev.filter((p) => p.id !== "custom")); setSelected(0); };
  const onDockAction = (s: Station, act: DockAction) => {
    setDockMenu(null);
    if (act === "start" || act === "end") {
      const t: Target = act === "start" ? "origin" : "destination";
      const pl: Place = { lat: s.lat, lon: s.lon, label: s.name };
      set(t, pl);
      setText((x) => ({ ...x, [t]: s.name }));
      autoGo(t, pl);
      return;
    }
    if (!bikePlan) return;
    if (startsOnBike(bikePlan)) { setStatus("Custom docks aren't available when you start with a bike. Turn that option off to edit docks."); return; }
    const next = editChain(bikePlan.stations, s, act);
    if (!next) return;
    if (bikePlan.id !== "custom") startEdit(bikePlan);
    setEditing(true);
    rebuildCustom(next);
  };
  // ---- Pass-through points: long-press the map → "Pass through here" (opens the editor if it isn't open yet) ----
  const canVia = !!bikePlan && !startsOnBike(bikePlan) && !ride.active;
  const editVias = (next: ViaPoint[]) => {
    if (!bikePlan) return;
    if (bikePlan.id !== "custom") startEdit(bikePlan);
    setEditing(true);
    rebuildCustom(bikePlan.stations, next);
  };
  const addVia = async (lat: number, lon: number, label: string | null) => {
    setMenu(null);
    setPicking(null);
    if (!bikePlan) return;
    setStatus("Updating your route…");
    // A name for the list and the map, if the address lookup answers quickly; the route doesn't wait long for it.
    const name = label ?? await Promise.race([reverseGeocode(lat, lon).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
    const next = insertVia(bikePlan, { lat, lon, ...(name ? { label: name } : {}) });
    if (!next) {
      setStatus((bikePlan.vias?.length ?? 0) >= MAX_VIAS ? `A route can pass through at most ${MAX_VIAS} points. Remove one first.` : "The route already passes through there.");
      return;
    }
    editVias(next);
  };
  const dropVia = (i: number) => { setViaMenu(null); if (bikePlan?.vias) editVias(removeVia(bikePlan.vias, i)); };
  const shiftVia = async (i: number, lat: number, lon: number) => {
    if (!bikePlan?.vias?.[i]) return;
    const name = await Promise.race([reverseGeocode(lat, lon).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
    editVias(moveVia(bikePlan.vias, i, { lat, lon, ...(name ? { label: name } : {}) }));
  };

  // Navigation on the map: what's left of the leg, what's done, and the next turn.
  const navLeg = ride.active && !ride.done ? ride.trip.legs[ride.nav.leg] ?? null : null;
  const rideLeg = useMemo(() => (navLeg ? remainingLine(navLeg, ride.nav.along) : null), [navLeg, ride.nav.along]);
  const rideDone = useMemo(() => (navLeg ? doneLine(navLeg, ride.nav.along) : null), [navLeg, ride.nav.along]);
  const nextTurn = ride.view?.next && ride.view.next.type !== MT.Destination && navLeg ? pointAlong(navLeg, ride.view.next.at) : null;
  const turnAt = useMemo(() => nextTurn, [nextTurn?.lat, nextTurn?.lon]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={`app${ride.active ? " riding" : ""}`} style={{ ["--sheet-h" as string]: `${ride.active ? dockH : sheetH}px`, ["--nav-top" as string]: `${navTop}px` }}>
      <MapView
        center={MAP_CENTER}
        stations={stations}
        origin={origin}
        destination={destination}
        plan={plan}
        boundary={boundary}
        pin={menu}
        focus={focus}
        coveredBottom={ride.active ? dockH : isPhone() ? Math.min(sheetH, Math.round(vh * 0.78)) : 0}
        onMapClick={onMapClick}
        onLongPress={onLongPress}
        onMovePoint={onMovePoint}
        me={ride.active ? (ride.shown ? { ...ride.shown, accuracy: ride.nav.distToRoute < 20 ? undefined : ride.fix?.accuracy } : null) : null}
        loadedAt={loadedAt}
        refreshing={refreshing}
        onRefresh={refreshStations}
        follow={ride.active && ride.follow}
        leg={rideLeg}
        legDone={rideDone}
        legKey={ride.active ? `${ride.nav.leg}:${navLeg?.rerouted ? "r" : ""}:${navLeg?.toName ?? ""}` : ""}
        turnAt={turnAt}
        coveredTop={ride.active ? navTop : 0}
        legFocus={legFocus}
        compass={ride.active}
        dark={dark}
        heading={ride.active ? ride.heading : null}
        onUserPan={() => ride.setFollow(false)}
        chainIds={chainIds}
        onDockAction={onDockAction}
        onDockPress={(s) => setDockMenu(s)}
        onViaPress={canVia ? (i) => setViaMenu(i) : undefined}
        onMoveVia={canVia ? shiftVia : undefined}
      />
      {ride.active && plan && destination && (
        <NavigationView
          nav={ride}
          plan={plan}
          stations={stations}
          voice={cues}
          onVoice={() => setCues((c) => { writeCues(!c); return !c; })}
          onStop={() => { timer.stop(); ride.stop(); }}
          onHeights={onNavHeights}
          onFocusStation={(s) => { ride.setFollow(false); setFocus({ lat: s.lat, lon: s.lon, n: Date.now() }); }}
          onOverview={() => { ride.setFollow(false); setLegFocus((n) => n + 1); }}
          timer={timer}
          allowSim={allowSim}
        />
      )}
      {busy && (
        <div className="working-pill" role="status" aria-live="polite">
          <span className="spin-bike"><BikeIcon size={20} /></span> Working
        </div>
      )}
      {ride.active && !ride.done && !ride.follow && (
        <button className="recenter" onClick={() => ride.setFollow(true)} aria-label="Follow my position">
          <TargetIcon size={20} /> Re-center
        </button>
      )}
      {plan && !plan.walkOnly && !ride.active && (
        <button className="start-fab" onClick={startRide}><BikeIcon size={20} /> Start</button>
      )}
      {plan?.walkOnly && destination && !ride.active && (
        <button className="start-fab" onClick={startRide}><WalkIcon size={20} /> Start</button>
      )}
      {plans.length > 0 && !ride.active && (
        <div className="back-row">
          <button className="back-fab" onClick={goBack}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
            Back
          </button>
          {plan && !editing && (
            <button className="share-fab" onClick={shareRoute} aria-label="Share this route" title="Share this route">
              <ShareIcon size={20} />
            </button>
          )}
          {bikePlan && !startsOnBike(bikePlan) && !(editing && bikePlan.id === "custom") && (
            <button className="edit-fab" onClick={() => startEdit(bikePlan)} aria-label="Edit this route's docks" title="Edit docks">
              <PencilIcon size={20} />
            </button>
          )}
        </div>
      )}
      {themeBtn("on-desktop")}
      {about && <AboutDialog onClose={() => setAbout(false)} />}
      {toast && <div className="toast" role="status">{toast}</div>}
      {/* The weather sits in the map's top-left corner on every screen (the panel is a moving sheet, so it can't live inside it). */}
      {!ride.active && <WeatherChip className="wx-map" lat={(origin ?? destination)?.lat ?? 43.0731} lon={(origin ?? destination)?.lon ?? -89.4012} tripMinutes={plans.length ? plans[selected]?.totalMinutes ?? 30 : 30} />}
      {resume && !ride.active && (
        <div className="resume" role="alertdialog" aria-label="Resume your ride">
          <div><b>Resume your ride?</b><span>To {resume.destination.label.split(",")[0]}</span></div>
          <button className="resume-go" onClick={resumeRide}>Resume</button>
          <button className="resume-x" onClick={dismissResume} aria-label="Dismiss">✕</button>
        </div>
      )}
      <aside ref={panelEl} className={`panel${fitForm ? " fit" : ""}${dragH != null || formDrag != null ? " dragging" : ""}${fitForm && formHidden ? " hidden-form" : ""}${plans.length && !ride.active ? " show-routes" : ""}${slideDrag != null ? " sliding" : ""}`} style={fitForm ? ({ transform: `translateY(${formDrag ?? (formHidden ? hiddenY : 0)}px)` } as React.CSSProperties) : levels && slidingRoutes ? ({ transform: `translateY(${slideDrag ?? levels[detail]}px)`, ["--slide-y" as string]: `${slideDrag ?? levels[detail]}px` } as React.CSSProperties) : undefined}>
        {infoBtn("on-desktop")}
        <div className="grab" onPointerDown={onGrabDown} onPointerMove={onGrabMove} onPointerUp={onGrabUp} onPointerCancel={onGrabUp}>
          <span />
        </div>
        <header className="brand" onPointerDown={onGrabDown} onPointerMove={onGrabMove} onPointerUp={onGrabUp} onPointerCancel={onGrabUp}>
          <img src={`${import.meta.env.BASE_URL}badgergo-logo.png`} alt="" width={44} height={44} />
          <h1>BadgerGo!{import.meta.env.MODE === "prototype" && <span className="proto-tag">Prototype</span>}</h1>
          {infoBtn("in-header")}
          {themeBtn("in-header")}
        </header>

        <div className="scroll">
          <section className="card where form-only">
            {(["origin", "destination"] as Target[]).map((t) => (
              <div className="loc-row" key={t}>
                <span className={`dot ${t === "origin" ? "start" : "end"}`} aria-hidden="true" />
                <input
                  value={text[t]}
                  placeholder={t === "origin" ? "Memorial Union" : "Union South"}
                  aria-label={t === "origin" ? "Start" : "End"}
                  onChange={(e) => {
                    setText({ ...text, [t]: e.target.value });
                    if (e.target.value.trim()) onType(t, e.target.value); else showMine(t);
                  }}
                  onFocus={() => { if (!text[t].trim()) showMine(t); }}
                  onBlur={() => setTimeout(() => setSugg((x) => (x?.t === t ? null : x)), 150)}
                  onKeyDown={(e) => e.key === "Enter" && search(t)}
                />
                {t === "destination" && text.destination && (
                  <button
                    className="icon-btn clear-btn"
                    onClick={() => {
                      cancelSearch(); // a search still running for the old end is dropped
                      setText((x) => ({ ...x, destination: "" }));
                      setDestination(null);
                      setPlans([]);
                      setSelected(0);
                      setSugg(null);
                      setStatus("End cleared. Search or pick a new end point.");
                    }}
                    title="Clear end"
                    aria-label="Clear end"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                  </button>
                )}
                {t === "origin" && (
                  <button className="icon-btn" onClick={useMyLocation} disabled={busy} title="Use my location" aria-label="Use my location">
                    <TargetIcon />
                  </button>
                )}
                <button
                  className={`icon-btn${picking === t ? " on" : ""}`}
                  onClick={() => setPicking(picking === t ? null : t)}
                  title="Pick on map"
                  aria-label={`Pick ${t === "origin" ? "start" : "end"} on map`}
                >
                  <PinIcon />
                </button>
                <button className="icon-btn" onClick={() => search(t)} disabled={busy} title="Search" aria-label="Search">
                  <SearchIcon />
                </button>
                {sugg?.t === t && (
                  <ul className="suggest" role="listbox">
                    {sugg.items.map((c, n) => (
                      <li key={n + c.name + (c.via ?? "")} role="option" onPointerDown={(e) => { e.preventDefault(); pickCampus(t, c); }}>
                        <b>{c.name}</b>
                        <span>{c.via ? `${c.via} · ` : ""}{c.address || "UW–Madison"}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            {picking && <p className="hint-line">Tap the map to set the {picking === "origin" ? "start" : "end"}.</p>}
          </section>

          <button className="primary form-only" onClick={() => go()} disabled={!origin || !destination || !stations.length || busy || (plans.length > 0 && sigOf(origin, destination) === doneSig)}>
            {busy ? "Working…" : "Find routes"}
          </button>
          {!plans.length && <NearestDocks stations={stations} onFocusStation={(s) => setFocus({ lat: s.lat, lon: s.lon, n: Date.now() })} />}
          {plans.length > 0 && !ride.active && (
            <div className="trip-head">
              <h2 className="trip-title">
                {(text.origin || origin?.label.split(",")[0] || "Start")} to {(text.destination || destination?.label.split(",")[0] || "End")}
              </h2>
              <button className="panel-back" onClick={goBack}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
                Back
              </button>
            </div>
          )}
          {cachedAt && <p className="status warn" role="status">No signal: bike and dock counts are from {ago(cachedAt)} and may be out of date.</p>}
          {(status || canRefresh || refreshing) && <p className="status">
            {status}
            {(canRefresh || refreshing) && (
              <>
                {" "}
                <button className="link-btn" onClick={refreshStations} disabled={refreshing}>
                  {refreshing ? "Refreshing BCycle data…" : "Refresh BCycle data"}
                </button>
              </>
            )}
          </p>}
          {backup && (
            <p className="status warn">Preference router unavailable ({backup}). Used a backup that ignores road preferences; try again in a few minutes.</p>
          )}

          <div className="advanced form-only">
            <button className="adv-toggle" onClick={() => setAdvanced((v) => !v)} aria-expanded={advanced}>
              <span>Advanced options</span>
              <span className="adv-sum">{haveBike ? (swapsOn ? `on a bike, docks within ${minutesLeft} min · ` : "on a bike · ") : ""}{swapsOn ? `swaps up to ${maxRide} min` : "no swaps"}</span>
              <svg className={`chev${advanced ? " open" : ""}`} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            {advanced && (
              <div className="adv-body">
          <section className="card">
            <h2>Starting with a bike</h2>
            <label className="check bike-row">
              <input type="checkbox" checked={haveBike} onChange={(e) => setHaveBike(e.target.checked)} />
              <span className="bike-text">
                <span className="nw">I'm already on a bike{haveBike && swapsOn ? "." : ""}</span>
                {haveBike && swapsOn && (
                  <span className="nw">
                    {" Dock within "}
                    <input className="left-input" type="number" inputMode="numeric" min={0} max={STUDENT_PLAN.freeMinutes} step={1} value={leftText} aria-label="Free minutes left on your bike"
                      onChange={(e) => setLeftText(e.target.value)} onBlur={() => setLeftText(String(minutesLeft))} onFocus={(e) => e.target.select()} />
                    {" mins to stay free"}
                  </span>
                )}
              </span>
            </label>
          </section>

          <section className="card">
            <h2>Bike swapping</h2>
            <label className="check">
              <input type="checkbox" checked={swapsOn} onChange={(e) => setSwapsOn(e.target.checked)} />
              <span>Enable swaps to limit undocked time</span>
            </label>
            {swapsOn ? (
              <div className="indent">
                <div className="slider-head"><span>Max time between docks (for comfort)</span><b>{maxRide} min</b></div>
                <input type="range" min={5} max={30} step={5} value={maxRide} onChange={(e) => setMaxRide(+e.target.value)} />
              </div>
            ) : (
              <p className="muted">Keep in mind that BCycle's student plan is first 30 min free, then $8 per extra 30 min.</p>
            )}
          </section>

          <section className="card">
            <h2>Terrain preferences</h2>
            <TerrainPicker prefs={prefs} onChange={setPrefs} />
          </section>

              </div>
            )}
          </div>

          <div className="strip-wrap">
            {!phone && !editing && plans.length > 1 && (
              <button className="strip-arrow left" onClick={() => step(-1)} disabled={selected === 0} aria-label="Previous route">‹</button>
            )}
            <ul
              className={`plans${editing || plans.length === 1 ? " single" : ""}`}
              ref={strip}
              onScroll={onStripScroll}
              onTouchStart={(e) => { touch.current = (e.target as Element).closest(".tile") ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY, vert: false }; }} // grabbing a dock tile reorders; it must not slide the sheet
              onTouchMove={(e) => {
                const t = touch.current;
                if (!t || !phone || !levels) return;
                const fx = e.touches[0].clientX - t.x, fy = e.touches[0].clientY - t.y;
                if (!t.vert && Math.abs(fy) > 8 && Math.abs(fy) > Math.abs(fx) * 1.2) t.vert = true;
                if (t.vert) setSlideDrag(Math.max(0, Math.min(levels[0], levels[detail] + fy)));
              }}
              onTouchEnd={(e) => {
                const t = touch.current; touch.current = null;
                if (!t || !phone || !levels) return;
                setSlideDrag(null);
                if (!t.vert) return;
                const fy = e.changedTouches[0].clientY - t.y;
                const pos = Math.max(0, Math.min(levels[0], levels[detail] + fy));
                let best = 0;
                levels.forEach((y, i) => { if (Math.abs(y - pos) < Math.abs(levels[best] - pos)) best = i; });
                if (best === detail && Math.abs(fy) > 24) best = Math.max(0, Math.min(2, detail + (fy < 0 ? 1 : -1))); // a flick moves one step
                setDetail(best);
              }}
              onPointerDown={onStripDown}
              onPointerMove={onStripMove}
              onPointerUp={onStripUp}
              onPointerCancel={onStripUp}
              onClickCapture={(e) => { if (justDragged.current) { e.stopPropagation(); e.preventDefault(); } }}
            >
              {(editing ? plans.filter((p) => p.id === "custom") : plans).map((p, i) => (
                <PlanCard
                  key={p.id}
                  plan={p}
                  index={i}
                  selected={i === selected}
                  trafficLevel={prefs.traffic}
                  onSelect={() => selectCard(i)}
                  onEdit={p.walkOnly || startsOnBike(p) ? undefined : () => startEdit(p)}
                  editing={editing && p.id === "custom"}
                  onRemoveStop={(k) => { const next = p.stations.filter((_, j) => j !== k); if (next.length >= 2) rebuildCustom(next, p.vias ?? []); }}
                  onReorder={(next) => rebuildCustom(next, p.vias ?? [])}
                  onRemoveVia={(k) => { if (p.vias) rebuildCustom(p.stations, removeVia(p.vias, k)); }}
                  onFocusVia={(k) => { const v = p.vias?.[k]; if (v) setFocus({ lat: v.lat, lon: v.lon, n: Date.now() }); }}
                  onDone={() => setEditing(false)}
                  onDiscard={discardCustom}
                  onFocusStation={(s) => setFocus({ lat: s.lat, lon: s.lon, n: Date.now() })}
                  stations={stations}
                  blurb={blurbs[p.id]}
                  onShare={!editing && i === selected ? shareRoute : undefined}
                  showCost={swapsOn}
                />
              ))}
            </ul>
            {!phone && !editing && plans.length > 1 && (
              <button className="strip-arrow right" onClick={() => step(1)} disabled={selected === plans.length - 1} aria-label="Next route">›</button>
            )}
          </div>
        </div>
        <a className="bcycle-logo" href="https://madison.bcycle.com/" target="_blank" rel="noopener noreferrer" title="Madison BCycle">
          <span>Using public data from</span>
          <img src={`${import.meta.env.BASE_URL}madison-bcycle-logo.png`} alt="Madison BCycle" height={30} />
        </a>
      </aside>
      {dockMenu && <DockMenu station={dockMenu} chainIds={chainIds} onAction={onDockAction} onClose={() => setDockMenu(null)} />}
      {viaMenu != null && bikePlan?.vias?.[viaMenu] && (
        <ViaMenu via={bikePlan.vias[viaMenu]} n={viaMenu + 1} onRemove={() => dropVia(viaMenu)} onClose={() => setViaMenu(null)} />
      )}
      {menu && (
        <PlaceMenu
          lat={menu.lat}
          lon={menu.lon}
          label={menu.label}
          onClose={() => setMenu(null)}
          onVia={canVia ? () => addVia(menu.lat, menu.lon, menu.label) : undefined}
          onSet={(t) => {
            place(t, menu.lat, menu.lon, menu.label);
            autoGo(t, { lat: menu.lat, lon: menu.lon, label: menu.label || `${menu.lat.toFixed(5)}, ${menu.lon.toFixed(5)}` });
            setMenu(null);
            setPicking(null);
          }}
        />
      )}
    </div>
  );
}
