# Bike Nav
`npm install && npm run dev` then open the printed URL. `npm test` runs the core tests.
- Change city in `src/config.ts` (BCycle system id from `gbfs.bcycle.com/<id>/gbfs.json`).
- `src/core/` is UI-free: gbfs, geocode, routing (provider interface), planner, pricing.

## Routing
- `src/core/planner.ts`: if one ride won't fit your limit, it searches for chains of swap docks (dock, re-rent, ride on), with no cap on how many, where every ride fits, ranked by total time (least detour first). From each dock it asks the router about the docks near where your limit would run out, tries the most promising states first (weighted A*), and drops any that can't beat the best chain found or that reach a dock no faster than an earlier path. There's a per-pick-up-dock request budget to protect the routing server. The straight-through ride is always listed for comparison.
- Pick-up and drop-off docks: the ~8 nearest get real walking times in one matrix request (lakes, rivers and dead ends make straight-line distance misleading), and the 3 best for *walk + ride still to go* are kept, plus the closest walk.
- Swap stops must be renting as well as taking bikes back.
- Ranking (`effortMinutes`): within limit → cheapest → traffic → trip time plus ranking-only allowances: 3 min per swap (`SWAP_HASSLE_MINUTES`), 1–3 min for a dock with only 1–2 bikes / open docks, 1 min for unlocking and docking. Displayed times are unchanged.
- `pruneDominated` drops any route another one matches or beats on every count (time, cost, swaps, walking, dock risk, traffic), and at most 5 bike routes are shown.
- Road preferences (`src/core/prefs.ts`) are passed to the public Valhalla router (`valhalla1.openstreetmap.de`). If it is down or slow, the app falls back to OSRM, which ignores them (the UI says so).
- Free public servers: fine for personal use, but self-host Valhalla for anything heavier.

## In-app navigation (Start)
Start opens turn-by-turn navigation inside BadgerGo (it replaced the old Ride mode, which handed each leg to Google/Apple Maps; those links are still under "Turns, timer & more").
- **Turns:** routes are requested from Valhalla with `directions_type: "instructions"` (OSRM with `steps=true` as the backup); without either, turns are worked out from the route's shape (`src/core/maneuvers.ts`).
- **Engine** (`src/core/navigation.ts`, UI-free and tested): snaps GPS fixes onto the route near the last position, tracks the next turn, arrival at docks, off-route (3 fixes outside a tolerance that grows with GPS inaccuracy), pace against the plan, ETA, and what to say (a heads-up 180 m / 70 m before a turn when riding / walking, then again at the turn).
- **Docks:** reaching a dock shows "Unlock a bike" / "Dock your bike" with live counts and one button (Got a bike / Docked). GPS also moves the trip on once you're clearly on the next leg. Leg changes start and stop the 30-minute timer; the panel shows free time against riding left ("~6 min to spare").
- **Off route:** reroutes from where you are (at most every 12 s). "Need to dock now?" and full-dock alternatives reroute in the app to the chosen dock.
- **Map:** follows you heading-up (route direction while on it, GPS course or compass otherwise); drag to look around, Re-center to follow again, the route button for an overview.
- **Web limits, and what the app does about them:** the screen is kept on with the Wake Lock API, or a silent looping video (`public/keep-awake.mp4`) where that's missing (older iPhones). Browsers pause pages that are hidden, so directions stop while the phone is locked or another app is open. On return the app takes the screen lock again, asks for a fresh fix, catches up (it can skip legs you finished meanwhile) and says the next instruction. The bike timer keeps alerting in the background through Web Push (below). Speech needs a first tap, which is the Start / Resume tap. Vibration works on Android only.
- **Testing at a desk:** add `?sim` to the address (always on in `npm run dev`), start a trip, then "Simulate this ride" under "Turns, timer & more". A fake rider moves along the route at 3x speed.

## BadgerGo UI notes
- Phones: the panel is a bottom sheet (drag the handle or tap it to cycle peek / half / full). Desktop (900 px+): left column.
- Tap a dock for its bikes/docks and an "Open in BCycle" link. Long-press (right-click on desktop) anywhere on the map to set it as start or end.
- **Pass through here:** with a bike route on screen, long-press (right-click) anywhere and choose "Pass through here". The route opens in the editor (if it isn't already) and is rebuilt to go through that spot without stopping. Points are kept in the order you'd reach them along the route (`src/core/vias.ts`, up to 8) and each is routed as part of the walk or ride it sits beside (`assignHops`). They show as numbered purple diamonds: tap one to remove it, drag it on desktop to move it; the edit card lists them under the walk or ride they belong to with an × each. Valhalla gets them as `type: "via"` locations (no stop, U-turn allowed, one leg); OSRM gets extra coordinates and its legs' steps are joined. They survive dock edits, go into Share links (`x` in the token; older links still open), and in-app navigation keeps the ones still ahead when it reroutes.
- Dock outlines: only once a route is selected, its pick-up dock is green / yellow / red by bikes (more than 2 / 1-2 / none) and its swap or end docks by open docks. Every other dock (and all docks before a route exists) the ring is a gauge: blue up to the share of bikes, white above.
- City limits (`BOUNDARY_OSM_ID` in `src/config.ts`) come from OpenStreetMap on first load and are cached in the browser. Outside them is dimmed 40%.
- Logo: `public/badgergo-logo.png`. The Inter font loads from Google Fonts (see `index.html`).
- A copy of the project from before this redesign is in `backups/2026-11-17-before-badgergo/`.

## Prototype at badgergo.app/prototype

Try the app as it is in this folder on a phone without touching the live site:

```
npx wrangler login        # once
npm run deploy:prototype  # builds with --mode prototype, deploys the Worker "badgergo-prototype"
```

- It's a separate Worker (`wrangler.prototype.jsonc`) on the route `badgergo.app/prototype*`. A route beats the site's own domain for its paths, like the stats Worker on `/api/*`. The live site, its GitHub build and the stats Worker are untouched.
- The build (`vite build --mode prototype`) uses the base `/prototype/` and writes to `dist-prototype/prototype/`, because the Worker serves files by their full path. It also gets its own app manifest ("BadgerGo! Prototype", scope `/prototype/`), so installing it never replaces the real app, plus `noindex` headers and a "Prototype" tag in the header.
- The service worker is scoped to `/prototype/` with its own cache names, and each copy only clears its own old caches.
- It uses the same router (`VITE_VALHALLA_URL` from `.env.local`) and the same `/api` Worker (bike-timer pushes work), but it doesn't add to the usage counts.
- Simulation: open `badgergo.app/prototype/?sim`.
- To take it down: `npx wrangler delete -c wrangler.prototype.jsonc` (the `/prototype` path then falls back to the main site).

## Analytics dashboard

Anonymous usage counts, shown at `https://badgergo.app/analytics` (anyone with the link can open it; it is marked `noindex`).

- **What is counted:** per day, how many devices opened the app (unique over 1/7/30/90 days), new devices, devices open by hour, device kind, browser vs Home Screen app, and counts of a few features (routes planned, rides started, shares, edits, timer, alerts, nearest bike/dock). No identifiers, places, or routes are sent. Browsers with Do Not Track / Global Privacy Control on, automated browsers and bots are not counted.
- **Two deploys, on purpose:** the site is built and deployed by Cloudflare from GitHub (Node 22, pinned in `.node-version` because wrangler needs it); the stats Worker is deployed by hand with `npm run deploy:stats`. The site's config is `wrangler.jsonc` (assets from `dist/`); the stats Worker's is `wrangler.stats.jsonc`. Don't swap them: Cloudflare's "Retry build" rebuilds the old commit, so after fixing a build push a new commit instead.
- **How:** a separate Cloudflare Worker (`worker/`, config in `wrangler.stats.jsonc`) on the route `badgergo.app/api/*` keeps the counts in a SQLite Durable Object. The site itself stays static. The page and the reporting code live in `src/analytics/` and `src/ui/usage.ts`.
- **Deploy the counter once** (the zone `badgergo.app` must be on your Cloudflare account):
  ```
  npm install
  npx wrangler login
  npm run deploy:stats
  ```
  Then deploy the site as usual. Numbers start from the first visit after both are live.
- `npm run build` type-checks the app and the worker; `npm test` covers both.

## Bike timer notifications

While the bike timer runs and the rider has switched to another app, phones freeze BadgerGo after about a minute, so the page can't update its own notification. Instead the same Worker pushes it (Web Push): once a minute it sends the countdown, and at 10 min, 5 min, time-up and each extra charge it sends a louder alert. Without this set up the app falls back to updating the notification itself, which stops about a minute after the rider leaves the app.

- **One-time setup** (after `npm run deploy:stats` works):
  ```
  npm run vapid          # prints the two commands below with your new key pair
  npx wrangler secret put VAPID_PUBLIC_KEY -c wrangler.stats.jsonc
  npx wrangler secret put VAPID_PRIVATE_JWK -c wrangler.stats.jsonc
  npm run deploy:stats
  ```
  Until both secrets exist, `/api/push/key` answers 404 and the app uses its own notifications. Keep the private value out of the repo.
- **iPhone:** web push only works for the Home Screen app (iOS 16.4 or later). In Safari the app keeps its old behaviour.
- **What the server keeps:** only while a ride is on, the phone's push address and the ride's start time. They are deleted when the rider taps Stop, when the phone drops the subscription, or after 3 hours. Only real push services (Google, Apple, Mozilla, Microsoft) are accepted as destinations.
