import { useEffect, useRef, useState } from "react";
import { isIos } from "../core/bcycle";
import { clock, type TimerAlert, type TimerState } from "../core/bikeTimer";
import { canDock, fullReason, fullWarning, nearestOpenDocks, type DockChoice } from "../core/dockNow";
import { haversine } from "../core/geo";
import { bearingOf, MT } from "../core/maneuvers";
import { googleDirectUrl } from "../core/navLinks";
import { bearingAlong, pointAlong, spareMinutes, type NavStep } from "../core/navigation";
import { formatDistance } from "../core/ride";
import { streetViewUrl } from "../core/streetView";
import type { LatLng, Plan, Station } from "../core/types";
import type { AwakeState } from "./keepAwake";
import type { NotifyState } from "./notify";
import { BikeIcon, CheckIcon, ClockIcon, CloseIcon, DockIcon, ExternalIcon, RouteIcon, VolumeIcon, VolumeOffIcon, WalkIcon } from "./icons";
import { TurnArrow } from "./TurnArrow";
import type { Navigation } from "./useNavigation";

export interface TimerApi { running: boolean; state: TimerState | null; alert: TimerAlert | null; start: (usedMin?: number) => void; stop: () => void; notify: NotifyState; enableNotify: () => void }

interface Props {
  nav: Navigation;
  plan: Plan;
  stations: Station[];
  voice: boolean;
  onVoice: () => void;
  onStop: () => void;
  /** Heights of the top banner and the bottom sheet, so the map keeps the rider clear of them. */
  onHeights: (top: number, bottom: number) => void;
  onFocusStation: (s: Station) => void;
  /** Show the whole leg (stop following). */
  onOverview: () => void;
  timer: TimerApi;
  /** Offer "Simulate ride" (?sim in the address, or the dev server). */
  allowSim: boolean;
}

const CARDINAL = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
const cardinal = (deg: number) => CARDINAL[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
const strip = (t: string) => t.replace(/\.$/, "");
const timeOfDay = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const mins = (m: number) => { const t = Math.max(1, Math.round(m)); return t < 60 ? `${t} min` : `${Math.floor(t / 60)} h ${t % 60} min`; };
const miles = (m: number) => (m < 160 ? formatDistance(m) : `${(m / 1609.34).toFixed(1)} mi`);

/** In-app navigation: the turn banner on top, and the trip panel at the bottom. */
export function NavigationView({ nav, plan, stations, voice, onVoice, onStop, onHeights, onFocusStation, onOverview, timer, allowSim }: Props) {
  const top = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const [dockList, setDockList] = useState(false);
  const { trip, nav: s, view: v } = nav;
  const leg = trip.legs[s.leg];

  useEffect(() => {
    const t = top.current, b = bottom.current;
    if (!t || !b) return;
    const report = () => onHeights(t.offsetHeight, b.offsetHeight);
    const ro = new ResizeObserver(report);
    ro.observe(t); ro.observe(b);
    report();
    return () => { ro.disconnect(); onHeights(0, 0); };
  }, [onHeights]);

  if (!leg || !v) return null;
  const live = leg.dockId ? stations.find((x) => x.id === leg.dockId) : undefined;
  const pos = nav.shown;

  // ---- Free time against riding left (the 30-minute window) ----
  let spare: number | null = null;
  if (leg.kind === "ride" && timer.running && timer.state && v.rideLeftMin != null && !s.arrived) {
    spare = spareMinutes(timer.state.remainingSec / 60, v.rideLeftMin);
  }

  return (
    <>
      <div className={`nv-top${s.arrived || nav.done ? " arrived" : ""}${s.offRoute || nav.rerouting ? " off" : ""}`} ref={top}>
        <Banner nav={nav} live={live} pos={pos} />
      </div>

      <div className="nv-sheet" ref={bottom} role="region" aria-label="Navigation">
        <div className="nv-summary">
          <button className="nv-end" onClick={onStop} aria-label="End navigation"><CloseIcon size={20} /></button>
          <div className="nv-eta" aria-live="off">
            <b>{nav.done ? "Arrived" : timeOfDay(Date.now() + v.tripLeftMin * 60_000)}</b>
            <span>{nav.done ? "" : <>{mins(v.tripLeftMin)} · {miles(v.tripLeftM)}{v.pace < 0.9 ? " · ahead of plan" : v.pace > 1.15 ? " · slower than plan" : ""}</>}</span>
          </div>
          <button className={`nv-icon${voice ? " on" : ""}`} onClick={onVoice} aria-pressed={voice} aria-label={voice ? "Mute voice directions" : "Turn on voice directions"}>
            {voice ? <VolumeIcon size={20} /> : <VolumeOffIcon size={20} />}
          </button>
          <button className="nv-icon" onClick={onOverview} aria-label="Show the whole leg" title="Overview"><RouteIcon size={20} /></button>
        </div>

        <ol className="nav-steps nv-legs" aria-label="Trip legs" style={{ "--n": trip.legs.length } as React.CSSProperties}>
          {trip.legs.map((l, i) => (
            <li key={i} className={i < s.leg || (i === s.leg && nav.done) ? "past" : i === s.leg ? "now" : ""}>
              <span className="dot">{i < s.leg ? <CheckIcon size={12} /> : l.kind === "ride" ? <BikeIcon size={13} /> : <WalkIcon size={13} />}</span>
            </li>
          ))}
        </ol>
        <div className="nv-leg">
          {leg.kind === "ride" ? <BikeIcon size={16} /> : <WalkIcon size={16} />}
          <span>
            {leg.kind === "ride" ? "Ride" : "Walk"} to <b>{leg.toName}</b>
            {live && !nav.done ? <i> · {leg.kind === "ride" ? `${live.isReturning ? live.docksAvailable : 0} open docks` : `${live.isRenting ? live.bikesAvailable : 0} bikes`}</i> : null}
          </span>
          <small>Leg {s.leg + 1} of {trip.legs.length}</small>
        </div>

        {nav.error && s.fixes > 0 && <div className="nv-note warn" role="alert">{nav.error}</div>}

        {/* The end of the ride's dock is full or closed: say so now, with what's near. */}
        {leg.kind === "ride" && !nav.done && (() => {
          const w = fullWarning(leg.dockId, stations);
          return w ? (
            <div className="nav-full" role="alert">
              <b>{w.station.name} {fullReason(w.station)} right now.</b>
              {w.alternatives.length ? <span>Open docks nearby:</span> : <span>No other open docks nearby.</span>}
              {w.alternatives.map((d) => <DockRow key={d.station.id} d={d} onFocus={onFocusStation} onGo={(st) => { setDockList(false); void nav.retarget(st); }} />)}
            </div>
          ) : null;
        })()}

        {spare != null && (
          <div className={`nv-spare ${spare >= 3 ? "ok" : spare >= 0 ? "tight" : "over"}`}>
            <ClockIcon size={18} />
            <span>
              <b>{timer.state!.phase === "over" ? `+${clock(-timer.state!.remainingSec)} over` : `${clock(timer.state!.remainingSec)} free`}</b>
              {" · "}~{mins(v.rideLeftMin!)} of riding left
            </span>
            <em>{spare >= 0 ? `~${Math.max(0, Math.round(spare))} min to spare` : `~${Math.ceil(-spare)} min over`}</em>
          </div>
        )}
        {spare != null && spare < 0 && (
          <button className="nav-dock-now" onClick={() => { setMore(true); setDockList(true); }}>You may run over: find the nearest open dock</button>
        )}

        {s.arrived && !nav.done && <ArrivalCard nav={nav} live={live} stations={stations} timer={timer} onFocusStation={onFocusStation} />}
        {nav.done && <button className="nav-primary" onClick={onStop}>Done</button>}

        {!nav.done && (
          <button className="nv-more-btn" onClick={() => setMore((m) => !m)} aria-expanded={more}>
            {more ? "Less" : "Turns, timer & more"}
          </button>
        )}
        {more && !nav.done && (
          <div className="nv-more">
            {v.upcoming.length > 0 && !s.arrived && (
              <ol className="nv-turns" aria-label="Upcoming turns">
                {v.upcoming.slice(0, 8).map((st, i) => (
                  <li key={i}>
                    <TurnArrow icon={st.icon} size={22} />
                    <span>{strip(st.text)}{st.walkBike ? <i> (walk your bike)</i> : null}</span>
                    <small>{formatDistance(Math.max(0, st.at - s.along))}</small>
                  </li>
                ))}
              </ol>
            )}

            {v.next && !s.arrived && <NextTurnStreetView leg={leg} step={v.next} />}

            {timer.running && timer.state ? (
              <BikeTimer s={timer.state} alert={timer.alert} onStop={timer.stop} notify={timer.notify} onEnableNotify={timer.enableNotify} />
            ) : leg.kind === "ride" ? (
              <button className="nav-timer-start" onClick={() => timer.start()}><ClockIcon size={18} /> Start the 30-min timer</button>
            ) : null}

            {leg.kind === "ride" && (
              <button className="nav-dock-now" onClick={() => setDockList((x) => !x)} aria-expanded={dockList}>
                {dockList ? "Hide docks" : "Need to dock now? Nearest open docks"}
              </button>
            )}
            {leg.kind === "ride" && dockList && (
              <div className="nav-docks">
                {!pos ? <span className="nav-docks-note">Finding your location…</span> : (() => {
                  const near = nearestOpenDocks(pos, stations, { limit: 3 });
                  return near.length ? near.map((d) => <DockRow key={d.station.id} d={d} onFocus={onFocusStation} onGo={(st) => { setDockList(false); void nav.retarget(st); }} />) : <span className="nav-docks-note">No open docks found nearby.</span>;
                })()}
              </div>
            )}

            <div className="nv-links">
              <a href={googleDirectUrl(leg.to, leg.kind === "ride" ? "bicycling" : "walking")}><ExternalIcon size={15} /> This leg in Google Maps</a>
              {isIos() && <a href={`https://maps.apple.com/directions?destination=${leg.to.lat.toFixed(6)},${leg.to.lon.toFixed(6)}&mode=${leg.kind === "ride" ? "cycling" : "walking"}`}><ExternalIcon size={15} /> Apple Maps</a>}
              <button onClick={nav.back} disabled={s.leg === 0}>Previous leg</button>
              <button onClick={nav.advance}>Skip to next leg</button>
            </div>

            <p className="nv-small">
              <AwakeLabel awake={nav.awake} />
              {" "}Directions pause if you lock the phone or switch apps; they pick up where you are when you come back.
            </p>
            {allowSim && <button className="nv-sim" onClick={nav.toggleSim}>{nav.simulating ? "Stop simulating" : "Simulate this ride (test mode)"}</button>}
          </div>
        )}
      </div>
    </>
  );
}

/** The instruction banner. Tap it to hear it again. */
function Banner({ nav, live, pos }: { nav: Navigation; live?: Station; pos: LatLng | null }) {
  const { trip, nav: s, view: v } = nav;
  const leg = trip.legs[s.leg];
  if (!leg || !v) return null;
  const tap = { onClick: nav.sayNow, role: "button", tabIndex: 0, "aria-label": "Say the next instruction" } as const;
  if (nav.done) {
    return <div className="nv-banner" {...tap}><TurnArrow icon="arrive" size={44} /><div><b>You've arrived</b><span>{leg.toName}</span></div></div>;
  }
  if (s.arrived) {
    const text = leg.kind === "walk" ? `Unlock a bike at ${leg.toName}` : leg.swap ? `Swap bikes at ${leg.toName}` : `Dock your bike at ${leg.toName}`;
    const sub = leg.kind === "walk"
      ? live ? `${live.isRenting ? live.bikesAvailable : 0} bikes here now` : "Then tap Got a bike"
      : live ? `${live.isReturning ? live.docksAvailable : 0} open docks here now` : "Then tap Docked";
    return <div className="nv-banner" {...tap}><DockIcon size={44} /><div><b>{text}</b><span>{sub}</span></div></div>;
  }
  if (nav.rerouting) {
    return <div className="nv-banner" {...tap}><span className="nv-spin" aria-hidden="true" /><div><b>Finding a new route…</b><span>to {leg.toName}</span></div></div>;
  }
  if (s.offRoute && pos) {
    const b = bearingOf(pos, leg.to);
    return <div className="nv-banner" {...tap}><TurnArrow icon="straight" size={44} className="nv-off-arrow" /><div><b>Off route</b><span>{leg.toName} is {formatDistance(haversine(pos, leg.to))} {cardinal(b)}</span></div></div>;
  }
  if (!s.fixes) {
    return <div className="nv-banner" {...tap}><span className="nv-spin" aria-hidden="true" /><div><b>Finding your location…</b><span>{nav.error || "Allow location access if your browser asks."}</span></div></div>;
  }
  const next = v.next;
  if (!next) return null;
  const isArrival = next.type === MT.Destination;
  return (
    <div className="nv-banner" {...tap}>
      <TurnArrow icon={next.icon} size={48} />
      <div>
        <em>{formatDistance(v.toNextM)}</em>
        <b>{isArrival ? (leg.kind === "ride" ? `${leg.toName} (dock)` : leg.toName) : strip(next.text)}</b>
        {next.walkBike && <span>Walk your bike here</span>}
        {v.then && <span className="nv-then">Then <TurnArrow icon={v.then.icon} size={16} /> {strip(v.then.text)}</span>}
      </div>
    </div>
  );
}

/** At a dock: what to do there, with the button that moves the trip on. */
function ArrivalCard({ nav, live, stations, timer, onFocusStation }: { nav: Navigation; live?: Station; stations: Station[]; timer: TimerApi; onFocusStation: (s: Station) => void }) {
  const leg = nav.trip.legs[nav.nav.leg];
  if (leg.kind === "walk") {
    const none = live && (!live.isRenting || live.bikesAvailable === 0);
    const alt = none ? stations.filter((x) => x.id !== live!.id && x.isRenting && x.bikesAvailable > 0).map((x) => ({ station: x, meters: haversine(live!, x) })).sort((a, b) => a.meters - b.meters).slice(0, 2) : [];
    return (
      <div className="nv-arrive">
        {none && <span className="warn">No bikes here right now.{alt.length ? " Closest with bikes:" : ""}</span>}
        {alt.map((d) => (
          <button key={d.station.id} className="dock-row-info" onClick={() => onFocusStation(d.station)}>
            <b>{d.station.name}</b><span>{formatDistance(d.meters)} · {d.station.bikesAvailable} bike{d.station.bikesAvailable === 1 ? "" : "s"}</span>
          </button>
        ))}
        <button className="nav-primary" onClick={nav.advance}><BikeIcon size={18} /> Got a bike, start riding</button>
        <small>Starts your 30-minute timer.</small>
      </div>
    );
  }
  const ok = !live || canDock(live);
  return (
    <div className="nv-arrive">
      {!ok && <span className="warn">This dock {fullReason(live!)}. See the open docks above.</span>}
      <button className="nav-primary" onClick={nav.advance}><CheckIcon size={18} /> {leg.swap ? "Docked, now rent the next bike" : "Docked"}</button>
      {timer.running && <small>Stops your timer{leg.swap ? " and starts a fresh one for the next ride" : ""}.</small>}
    </div>
  );
}

/** Google Street View at the next turn, facing the way you'll go after it. */
function NextTurnStreetView({ leg, step }: { leg: Navigation["trip"]["legs"][number]; step: NavStep }) {
  const p = pointAlong(leg, step.at);
  const h = bearingAlong(leg, Math.min(leg.lengthM, step.at + 15));
  return (
    <a className="nv-sv" href={streetViewUrl(p, h)} target="_blank" rel="noreferrer">
      <ExternalIcon size={15} /> Street View of the {step.type === MT.Destination ? "dock" : "next turn"}
    </a>
  );
}

function AwakeLabel({ awake }: { awake: AwakeState }) {
  if (awake === "on" || awake === "fallback") return <b className="nv-awake on">Screen stays on.</b>;
  if (awake === "unsupported") return <b className="nv-awake">This browser can't keep the screen on: raise the auto-lock time in Settings.</b>;
  return <b className="nv-awake">Screen may turn off.</b>;
}

/** The running timer: big clock, a bar, and what it will cost to go over. */
function BikeTimer({ s, alert, onStop, notify, onEnableNotify }: { s: TimerState; alert: TimerAlert | null; onStop: () => void; notify: NotifyState; onEnableNotify: () => void }) {
  const over = s.phase === "over";
  const mmss = over ? `+${clock(-s.remainingSec)}` : clock(s.remainingSec);
  return (
    <div className={`nav-timer ${s.phase}`} role="timer" aria-live={alert ? "assertive" : "off"}>
      <div className="nav-timer-top">
        <span className="nav-timer-clock">{mmss}</span>
        <span className="nav-timer-label">{over ? "over the free time" : "left free"}</span>
        <button className="nav-timer-stop" onClick={onStop}>Stop timer</button>
      </div>
      <div className="nav-timer-bar" aria-hidden="true"><i style={{ width: `${Math.round(s.fraction * 100)}%` }} /></div>
      <small>
        {over
          ? `$${s.cost} so far. Next $8 in ${clock(s.nextChargeSec)}. Dock now.`
          : s.phase === "warn"
            ? `Dock within ${Math.max(1, Math.ceil(s.remainingSec / 60))} min to stay free.`
            : "Free for the first 30 minutes of each ride."}
      </small>
      {notify === "on" && <small className="nav-timer-note">Alerts at 10 and 5 min left, even if you switch apps.</small>}
      {notify === "off" && <button className="nav-timer-notify" onClick={onEnableNotify}>Turn on alerts at 10 and 5 min left</button>}
      {notify === "blocked" && <small className="nav-timer-note">Notifications are blocked for BadgerGo in your browser settings.</small>}
    </div>
  );
}

/** One open dock: tap the name to see it on the map, Go to ride there instead (in this app). */
function DockRow({ d, onFocus, onGo }: { d: DockChoice; onFocus: (s: Station) => void; onGo?: (s: Station) => void }) {
  const s = d.station;
  return (
    <div className="dock-row">
      <button className="dock-row-info" onClick={() => onFocus(s)}>
        <b>{s.name}</b>
        <span>{formatDistance(d.meters)} · {s.docksAvailable} open dock{s.docksAvailable === 1 ? "" : "s"}</span>
      </button>
      {onGo ? <button className="dock-row-go" onClick={() => onGo(s)}>Go</button> : <a className="dock-row-go" href={googleDirectUrl(s)}>Go</a>}
    </div>
  );
}
