import { describe, expect, it } from "vitest";
import { FallbackProvider, OsrmProvider, ValhallaProvider } from "./routing";
import { readSession, saveSession, type Session } from "./rideSession";
import { DEFAULT_PREFS, type Plan } from "./types";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("turn-by-turn from the routers", () => {
  it("Valhalla is asked for instructions and its maneuvers come back on the segment", async () => {
    let sent: any = null;
    const f = (async (_u: string, o: RequestInit) => {
      sent = JSON.parse(String(o.body));
      return json({ trip: { summary: { time: 120, length: 0.5 }, legs: [{ shape: "_c`|@~|`|@_ibE?", maneuvers: [
        { type: 1, instruction: "Bike north.", begin_shape_index: 0, length: 0.5, time: 120 },
        { type: 4, instruction: "You have arrived.", begin_shape_index: 1, length: 0, time: 0 },
      ] }] } });
    }) as unknown as typeof fetch;
    const [seg] = await new ValhallaProvider(DEFAULT_PREFS, f, "https://v.test").route("bike", { lat: 43, lon: -89 }, { lat: 43.0045, lon: -89 }, false);
    expect(sent.directions_type).toBe("instructions");
    expect(seg.maneuvers?.map((m) => m.type)).toEqual([1, 4]);
    expect(seg.maneuvers?.[0].lengthM).toBe(500);
  });

  it("OSRM is asked for steps", async () => {
    let url = "";
    const f = (async (u: string) => {
      url = u;
      return json({ code: "Ok", routes: [{ duration: 60, distance: 200, geometry: { coordinates: [[-89, 43], [-89, 43.0018]] }, legs: [{ steps: [
        { distance: 200, duration: 60, name: "Park St", maneuver: { type: "depart" } }, { distance: 0, duration: 0, name: "", maneuver: { type: "arrive" } },
      ] }] }] });
    }) as unknown as typeof fetch;
    const [seg] = await new OsrmProvider(f).route("walk", { lat: 43, lon: -89 }, { lat: 43.0018, lon: -89 }, false);
    expect(url).toContain("steps=true");
    expect(seg.maneuvers?.[0].instruction).toBe("Head out on Park St.");
  });

  it("walking matrix: pedestrian costing on the main router, the backup if that fails", async () => {
    const calls: string[] = [];
    const v = new ValhallaProvider(DEFAULT_PREFS, (async (_u: string, o: RequestInit) => {
      const b = JSON.parse(String(o.body)); calls.push(b.costing);
      return json({ sources_to_targets: [[{ to_index: 0, time: 300 }, { to_index: 1, time: null }]] });
    }) as unknown as typeof fetch, "https://v2.test");
    expect(await v.walkRow({ lat: 43, lon: -89 }, [{ lat: 43.01, lon: -89 }, { lat: 43.02, lon: -89 }])).toEqual([5, null]);
    expect(calls).toEqual(["pedestrian"]);
    const down = new ValhallaProvider(DEFAULT_PREFS, (async () => json({}, 500)) as unknown as typeof fetch, "https://v3.test");
    const osrm = new OsrmProvider((async () => json({ code: "Ok", durations: [[120]] })) as unknown as typeof fetch);
    const fb = new FallbackProvider(down, osrm);
    expect(await fb.walkRow({ lat: 43, lon: -89 }, [{ lat: 43.01, lon: -89 }])).toEqual([2]);
    expect(fb.fellBack).toBe(false); // a walking hiccup doesn't switch bike routing to the backup
  });
});

describe("saved trips with turn instructions", () => {
  const mem = () => { const m: Record<string, string> = {}; return { m, s: { getItem: (k: string) => m[k] ?? null, setItem: (k: string, v: string) => { m[k] = v; }, removeItem: (k: string) => { delete m[k]; } } }; };
  const seg = (extra: object = {}) => ({ mode: "bike", durationMin: 5, distanceM: 900, geometry: [[43.07, -89.4], [43.08, -89.41]], ...extra });
  const dock = (id: string) => ({ id, name: id, lat: 43.07, lon: -89.4 });
  it("keeps good maneuvers and drops damaged ones instead of failing", () => {
    const good = [{ type: 1, instruction: "Go.", begin: 0, lengthM: 1, timeSec: 1 }];
    const plan = { id: "p", stations: [dock("a"), dock("b")], walkToDock: seg({ maneuvers: [{ type: "x" }] }), rides: [seg({ maneuvers: good })], walkFromDock: seg(), label: "" } as unknown as Plan;
    const { s } = mem();
    saveSession({ plan, origin: { lat: 1, lon: 2, label: "A" }, destination: { lat: 3, lon: 4, label: "B" }, index: 0, savedAt: 1000 } as Session, s);
    const back = readSession(1500, s)!;
    expect(back.plan.rides[0].maneuvers).toEqual(good);
    expect(back.plan.walkToDock.maneuvers).toBeUndefined();
  });
});
