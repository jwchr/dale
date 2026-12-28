# "Get me the fuck to New York" screen (December 4, 2026)

Owner request (Jeff, Dec 4, 2026): one button that lists every bus he can still catch to Port
Authority, fastest first (the bus that gets him to Port Authority soonest), counting the drive to each stop. Title "Get me the fuck to New York",
Spanish "Llévame a Nueva York ya". Look approved on the v11 mock-up (Drive, "Dale - Get me to New
York mock (English|Spanish)", Jeff: "Yes, final"). Road routing: D93. Risky: precise rider location
leaves the phone, a new Worker route and a Worker deploy.

## What the rider sees
1. **Entry**: on the home screen, the trip button that today reads "Other ways" when the trip ends at
   Port Authority opens this screen instead (same place, new label). Only when the build setting
   `VITE_NY_NOW=1` is on; unset, the button stays "Other ways" exactly as today. Nothing else on home
   changes.
2. **Start from**: "Where I am" (phone GPS, `enableHighAccuracy`, 10 s timeout) or "Home". Home is
   saved on the phone only (localStorage), set with one tap from the current GPS fix. Never sent to
   GitHub, never in the build. GPS denied or timed out: "Can't get your location. Turn on location for
   this site or use Home." / "No podemos obtener tu ubicación. Activa la ubicación para este sitio o usa
   Casa." with a Home button (hidden if no home is saved).
3. **When**: Now / Leave at / Arrive by, with a time box for the last two (rules under Time below).
4. **Lines**: one checkbox per nearby base line (all on by default).
5. **Cards** (v11 look): dark board card, line color on the left stripe; LED sign with the route
   number, "NEW YORK" big and the route words (TURNPIKE EXPRESS, LOCAL VIA ...) small under it; the
   glowing "Live GPS" button with its age ("Live GPS · 40 s") to the right of the sign when the
   evidence has a fresh vehicle position, and under it the live prediction's own source and age line
   (same `t.live.rows.sourceAge` wording) on its own full-width row under the sign. The rule: the
   source and age line shows whenever any time on the card is a live prediction (live boarding, live
   Port Authority arrival, or both) and is hidden when none is; a card with live times but no vehicle
   position shows only that source and age line ("Prediction by NJ Transit 40s ago" / "Predicción de
   NJ Transit hace 40s", `t.live.rows.sourceAge`), which drops to its own full-width line under the
   sign when it does not fit beside it at 390 px (the Spanish line is about 33 characters); otherwise
   the word "Scheduled"; three flap-tile rows (am/pm one lowercase tile): Leave
   home/Leave now with "0.3mi · 🚗1 min · 🚶6 min" on one line, "Bus arrives at <stop>, <town>",
   "Arrives at Port Authority"; then "Total time: 39 min / 33 min by bus" on one line. The card with
   the shortest Total time gets a red "Fastest" tag on the left and a gold outline (ties: earliest
   Port Authority arrival, then trip instance id, so the pick is stable); Fastest is computed over the
   cards shown, after the line checkboxes filter them; in Now mode that is usually the first card, but in Leave at and Arrive by
   it may not be. A card with no Total time never gets it. Tapping Live GPS opens the existing bus
   check inline.
   - **One change from v11, for honesty**: when the boarding time is live but the Port Authority time
     is only scheduled (the feed gives no prediction that far), the Port Authority row gets a small
     "scheduled" / "programado" word. The reverse case gets the same treatment: when only the Port
     Authority arrival is predicted (evidence kind `no-prediction` with `arrival` set and no
     `boarding`), the boarding row ("Bus arrives at X") keeps the scheduled time with the small
     "scheduled" word and the Port Authority row shows the live time with no word. Each clock is
     qualified on its own (D54). All-live and all-scheduled cards look exactly like v11.
   - Walk time is left out of the drive line when unknown (never "0 min"). Walk is asked only for
     stops within 1.5 road miles.
6. **Footnote** (English / Spanish): "Road times: estimated from road speeds, no traffic. Data ©
   OpenStreetMap contributors (ODbL), routing by FOSSGIS." / "Tiempos de recorrido: estimados por la
   velocidad de las vías, sin tráfico. Datos © colaboradores de OpenStreetMap (ODbL), rutas de FOSSGIS."
   "OpenStreetMap contributors" / "colaboradores de OpenStreetMap" links to
   openstreetmap.org/copyright. A "Report a map error" / "Reportar un error del mapa" link goes to
   openstreetmap.org/fixthemap. When the road times came from the saved copy, it also says their date
   ("Road times from Nov 30" / "Tiempos de recorrido del 30 de nov.").
7. **Settings → Data source** gets one line, English and Spanish: "Get me to New York sends your exact
   location through Dale's server to FOSSGIS (routing.openstreetmap.de) to get road times. Dale keeps
   none of it; FOSSGIS keeps it in its server log." Plus the contact email (below).

English and Spanish for every string, 12-hour times, 390 px with no clipping (the drive line and the
sign must fit; Spanish "GPS en vivo" included).

## How it works
- **Since Dec 26, 2026:** the phone's own road map gives the drives, so every stop within the 3 miles is
  checked. The 80-stop cap below now covers only what the server is asked: walks, and drives when the
  phone has no road map (then the "could not be checked" notice shows). Live times are asked first for
  the 5 stops of each bus that let the rider leave latest and for its last stop here. When none of
  those 5 lets the rider catch the bus but it is still on its way to the last one, its other stops are asked at once.
- **Candidate stops** (pure TypeScript, `src/domain/nyNow.ts`, unit tests): stops before Port
  Authority with pickup, on the corridor base lines, within a 3-mile straight-line prefilter (4,828 m).
  The prefilter only limits the request; riders never see a straight-line distance. Only stops with at
  least one departure anywhere in the loaded schedule (any day, any time) are routed, not just in the
  current search window, so a later mode or time switch never needs new road times and the saved home
  copy always covers every stop a search could use; and all of them are routed before any bus is
  picked, up to a hard cap of 80 stops (2 batches of at most 40, so at most 4 FOSSGIS calls per search,
  within FOSSGIS's no-heavy-use terms). Over 80: sort by straight-line distance (ties by stop id), take
  the nearest 3 per line first, then fill to 80 by distance, and show "Some nearby stops could not be
  checked" / "No se pudieron revisar algunas paradas cercanas". Batches go one after another, nearest
  first. The first non-2xx answer, timeout or offline error stops the loop (no further batches): if a batch
  already succeeded, its stops count and the same notice shows; if none succeeded, it is the full
  failure fallback below ("Road times unavailable" banner, saved home copy or "Travel time unknown").
  The road-times loop has a generation number and its own AbortController, like the live loop: a new
  origin, a new GPS fix, a Drive-from switch or leaving the screen aborts it, and answers from an old
  generation are dropped. Home road times are saved on the phone only when every batch of that run
  succeeded, so a partial result never becomes the saved home copy.
- **Road times, phone side**: the phone posts (`content-type: application/json`) `{ origin: {lat, lon}, stops: [{id, lat, lon}] }` (at
  most 40 stops, body at most 8 KB) to `POST /v1/road-times` with a 30 s timeout (5 s past the Worker limit, room for a CORS preflight on a slow phone network, so the phone gets the Worker's answer or its 504). Stops over 3 road
  miles (car `driveMeters` > 4,828, compared before any rounding) are dropped on the phone.
- **Road times, Worker side**:
  - CORS: the route sits behind the Worker's existing shared handler, so the browser preflight
    (`OPTIONS`, `worker/service.ts:862`: 204 with `access-control-allow-methods` including POST and
    `access-control-allow-headers: content-type`) and `access-control-allow-origin:
    https://jwchr.github.io` plus `vary: Origin` on every reply, errors included, already apply. Tests
    cover the preflight and the header on a 200 and a 4xx/5xx.
  - Checks: method POST (else 405), `Origin` present and equal to `https://jwchr.github.io` (stricter
    than the shared check at `worker/service.ts:861`, which lets a missing Origin through; else 403), body ≤ 8 KB (else 413), every coordinate finite
    and inside the four states Dale answers for (`inServedArea`; until Dec 28, 2026 lat 39.5–41.5, lon −75.6 to −73.3), 1–40 stops with unique short ids (else 400).
  - Per-IP limit: 6 requests a minute per client IP, counted in memory in the Worker copy only, never
    written or logged (else 429). This route is a stateless exception to the "public shows totals
    only" check: it returns road times for the coordinates the caller sent, nothing stored.
  - Calls FOSSGIS OSRM `table`, coordinates in lon,lat order, origin first:
    `{base}/routed-car/table/v1/driving/{origin};{stops}?sources=0&destinations=1;2;…;N&annotations=duration,distance`.
    Then, at least 1.1 s later, `routed-foot` the same way for only the stops whose car distance is
    ≤ 1.5 miles (2,414 m), `annotations=duration`. Skipped when none qualify.
  - A stop whose car duration or distance is null is dropped. A null walk duration, or a failed foot
    call, gives `walkMin: null`; the car answer still returns.
  - Response 200: `{ askedAt, source: "FOSSGIS OSRM", stops: [{ id, driveMin, driveMeters, driveMiles, walkMin|null }] }`
    (`driveMeters` exact from OSRM, used for the 3-mile cut; minutes rounded up, `driveMiles` to 0.1 for display only). FOSSGIS error or bad answer → 503; over 25 s total → 504.
    Error bodies are a fixed code only (`{ error: "routing_unavailable" }`), never coordinates.
  - Every fetch is wrapped; on failure the Worker logs only a fixed code (for example
    `road_times_upstream_503`), never the URL, body or coordinates.
- **FOSSGIS terms** (routing.openstreetmap.de/about.html, checked Dec 4): valid User-Agent and
  correct referrer, one request per second at most, no scraping or heavy use; requests are saved in
  their server log. The Worker sends `User-Agent: Dale/<app version> (+https://jwchr.github.io/dale/; <contact>)`
  and `Referer: https://jwchr.github.io/dale/`. `<contact>` comes from a Worker plain-text setting
  `ROUTING_CONTACT` set at deploy, never in git; unset, the part is left out. The base URL is a
  constant in `worker/road-times.ts` (since Dec 26: as a setting it was never set, and every search
  failed); the Worker setting `ROUTING_BASE_URL` can still replace it. Both settings go in deploy-live-worker `existingNames` and the test
  bindings.
- **One-per-second gate** (`RoutingGate`, a small Durable Object, one instance, new migration tag
  `v2` with `new_sqlite_classes: ["RoutingGate"]`): a road-times request takes the gate once and
  holds it for both of its calls (car, then foot 1.1 s later), so every call is ≥ 1.1 s after the
  previous one across all Worker copies. The FOSSGIS fetches themselves run inside the Durable Object
  (the Worker passes it the checked request; the DO returns only the parsed minutes and miles), so the
  spacing holds no matter which Worker copy took the request. At most 1 request waits behind the one
  running; a 2nd waiting request gets 429 at once. FOSSGIS answered in 0.3 s to about 8 s per call
  when checked on Dec 4 (the wait was on their side, before the first byte, even for one stop), so one
  request (1.1 s spacing, car call, 1.1 s, foot call) can take about 18 s (one real 40-stop batch took 20 s); the Worker limit is 25 s
  (Dec 4 follow-up: the first 7 s limit, sized for 1 s answers, made road times fail on real calls).
  A waiter behind a slow request may reach its deadline; if its deadline would pass before its turn it
  gets 504 without calling FOSSGIS. The gate keeps its queue and last-call time in memory only. It also caps FOSSGIS calls at 240 an
  hour and 1,000 a day (429 `routing_limit` past that). Those call times (timestamps only, no rider data)
  are saved in the gate's own Durable Object storage before each FOSSGIS call and read back after a
  restart, so a restart does not reset the caps; if that storage cannot be read or written, the gate
  makes no FOSSGIS call and answers 503 (Dec 4 follow-up to the review finding that the caps reset).
  Cloudflare can restart a Durable Object, which loses that memory, so a fresh gate (no last-call time
  known) waits 1.1 s before its first call.
  The 1.1 s spacing is therefore guaranteed within one gate instance and across an ordinary restart; it
  is not guaranteed in Cloudflare's rare case of two instances briefly overlapping during a restart, where
  at most one pair of calls could fall closer than 1.1 s. FOSSGIS's own limit (about 1 request a second)
  stays respected on average. If the phone disconnects, a waiting request leaves the queue without calling FOSSGIS.
- **Precise location** (Jeff, D93): coordinates are sent as the phone reports them (5 decimals), not
  rounded. Privacy limits instead: only the Worker calls FOSSGIS, so the rider's IP and phone never
  reach it; the Worker stores nothing, has no cache, writes no coordinate to any log or archive, and
  Worker observability stays off (`worker/wrangler.jsonc` `"observability": { "enabled": false }`).
  FOSSGIS keeps route requests in its server log; the plan accepts that (D93).
- **Contact email**: the operator email Jeff chose is shown in Settings → Data source. It is a build
  setting (`VITE_CONTACT_EMAIL`, a GitHub repository variable) and the Worker setting `ROUTING_CONTACT`,
  never written into the repository. Missing setting: the line is hidden, the build still passes.
- **Saved road times**:
  - Home: after a successful Home search the phone keeps the answer in localStorage keyed by home +
    stop ids, with its date; reused for 30 days, so Home usually sends nothing. During an outage an
    older copy may still be used, always with its date. The saved home copy is used only when "Start
    from" is Home, never for "Where I am".
  - Where I am: never reused for a different fix, because two fixes a few meters apart can sit on
    opposite sides of a divided road. The phone takes one fix when the screen opens or the rider taps
    refresh, and posts once for it. Switching Now / Leave at / Arrive by, changing the time or line
    filter, and the 30 s live refresh reuse that answer (kept in memory only) and post nothing; a new
    post happens only for a new fix or a changed stop list.
- **Time** (all in `ds.meta.timezone`, America/New_York):
  - Departures come from the existing `departuresOn`, which already merges the previous service day's
    trips past 24:00 and the next day. It is called with the service date of the window's start
    (`localYmd(start)`) and, when the window ends on a later calendar day, also with that day
    (`localYmd(end)`); results are merged and de-duplicated by `tripInstanceId` plus boarding stop
    index, so each stop of one bus stays its own candidate. Collapsing to one card per bus happens
    only after live evidence and road times are applied to every stop. Like
    `src/domain/upcoming.ts`, candidates also include a bounded two-hour lookback (scheduled
    departures from start − 2 h, querying the previous calendar date too when that crosses midnight),
    only when the window start is less than 2 hours from now (Now mode, or a Leave at / Arrive by
    window starting soon); a later window skips it, since no live prediction reaches that far,
    so a bus scheduled at 11:55 pm but predicted at 12:15 am stays catchable; such a lookback bus is
    kept only when its live boarding time passes the catchability check, never on its scheduled time. Window: from the start
    time up to 4 hours ahead for Now and Leave at (start = the chosen time, tomorrow's when it rolled
    over); for Arrive by, from now up to the chosen time (also tomorrow's when it rolled over).
  - Leave at / Arrive by time box: a time earlier than now means tomorrow. On the spring-forward day a
    time that doesn't exist moves ahead by the one-hour gap (2:45 am becomes 3:45 am); on the fall-back
    day a time that happens twice means the first one (daylight time). This is the existing
    `zonedWallTime` rule (`src/domain/time.ts`, "compatible"), used as is so the app has one rule;
    tests assert 2:45 am → 3:45 am EDT and 1:30 am → 1:30 am EDT exactly. Known edge, accepted:
    during the second 1 am hour (EST), "Leave at 1:30" means the EDT 1:30, which has already passed,
    so it rolls to tomorrow's 1:30, like any past time.
- **Ranking** (`nyNowOptions`), with these formulas (live times used when the card's evidence has
  them, scheduled otherwise):
  - leaveBy = boarding − drive − 2 min (park-and-walk margin).
  - total = Port Authority arrival − leaveBy; by bus = Port Authority arrival − boarding.
  - A bus counts only if leaveBy ≥ the start time.
  - Inconsistent times: when the Port Authority arrival is not after boarding (for example live
    boarding 10:25 with only a scheduled 10:20 arrival), the arrival is shown as "Arrival time
    unknown" / "Hora de llegada desconocida", with no
    "by bus", no Total time and no Fastest tag. Such a card is never ranked by arrival: it goes after
    every card with a usable arrival, ordered by boarding (Arrive by leaves it out, since its arrival
    can't be checked against the chosen time). The check runs whichever side is live: when the
    boarding time is only scheduled and a live Port Authority arrival comes at or before it, the bus
    is running early and the boarding time can't be trusted, so catchability can't be checked and that
    stop is left out for this bus (never shown with a boarding time known to be wrong). The check runs
    per candidate stop, before the one-card-per-bus step, so a stale scheduled time at one stop never
    hides a usable live boarding time at another stop of the same bus. The same check runs on the no-road-times fallback
    cards.
  - Now = earliest Port Authority arrival first (the approved v11 order: "fastest" means reaching New
    York soonest; the Fastest tag separately marks the shortest door-to-door Total, which can be a later
    card); Leave at = leaveBy closest at or after the time; Arrive
    by = latest arrival not after the time.
  - One card per bus: the stop that lets you leave latest; ties by stop id, so the pick never changes
    between refreshes. Every catchable bus in the window is listed (no card cap), so no bus the
    rider could take is hidden.
  - Left out before ranking, as the home screen does: evidence kind `cancelled` or
    `destination-skipped` leaves out the whole bus (it will not reach Port Authority from any stop);
    `passed` or `boarding-skipped` leaves out only that boarding stop, and the bus is still offered at
    another candidate stop if that one is catchable.
- **Live evidence**: the existing `departureEvidence` per card, fed by the live departures batch.
  The existing `useLiveDepartures` caps one batch at `MAX_DEPARTURE_QUERIES` (50) and the Worker
  rejects larger ones, so the screen splits its de-duplicated requests (every candidate stop of every
  bus) into batches of at most 50, sent one after another on each 30 s refresh, and merges the answers
  before stop selection, exclusions and ranking. Batches are packed by `tripInstanceId`: all requests
  for one bus always go in the same batch (a bus has only a few candidate stops inside 3 road miles,
  far under 50), so a bus's evidence is never half answered. If one bus ever has more than 50
  requests, its requests fill consecutive batches and its evidence is decided only after all of them
  answer, merged before exclusions; if any of them fails, that bus stays scheduled, except that a cancelled or destination-skipped answer from a batch that did answer still wins over a sibling batch failure (the bus is left out). A cancellation applies to the whole
  trip: if any stop's evidence says the trip is cancelled, the whole bus is left out. "Passed" stays
  local to its own boarding stop (it only means the bus already left that stop): that stop is dropped
  and the bus is still offered at a later candidate stop it has not reached, if that one is catchable. A batch that fails leaves only its own buses scheduled. No request is cut.
  Each refresh run carries a generation number and its own AbortController, like the existing
  `useLiveDepartures` (`src/ui/useLiveDepartures.ts`): a new 30 s tick never starts while the last
  run is still going (it is skipped), and switching mode, time, line filter, Drive from, or a new
  location fix, or leaving the screen, aborts the running loop; answers whose generation is not
  the current one are dropped, never merged. Extra batches add no NJ Transit calls: the feed Durable Object
  polls NJ Transit only on its own interval and answers each batch from its saved feed. Evidence is attached only
  through its exact trip and date match (a future-day trip never gets live GPS). The Live GPS button
  lights only when the evidence has a fresh vehicle position (`gpsObservedAt` set, as the home board
  checks), with that position's age. Kind `live` without `gpsObservedAt` (a fresh boarding prediction,
  no vehicle position) still uses its live boarding time, shows no Live GPS button, and shows the
  source and age line above instead of "Scheduled", so a live time is never labeled scheduled. A `live` result with no arrival prediction keeps the scheduled
  Port Authority time and its "scheduled" word. A `no-prediction` result with a live `arrival` and no
  `boarding` keeps the scheduled boarding time (with its "scheduled" word), uses the live Port
  Authority arrival in the formulas, and shows that arrival prediction's source and age line; the
  Live GPS button still needs `gpsObservedAt`. `stale` and `unavailable` reuse the existing home-screen
  wording. Never invented; unknown is allowed.
- **When routing fails** (FOSSGIS down, 429, 503, 504, timeout, bad answer): banner "Road times
  unavailable", never straight-line miles. With a saved home copy (even expired), use it with its date.
  With none, cards list buses by Port Authority arrival, each marked "Travel time unknown" / "Tiempo de
  viaje desconocido", with no Leave row and no Fastest tag. Each bus still uses one stop, picked by the
  rule above (latest boarding, ties by stop id). These cards show only the "Bus arrives at" and
  "Arrives at Port Authority" rows and "<N> min by bus"; "Total time" is left out (never 0 or a
  guess). Order without road times: Now = buses boarding at or after now, earliest Port Authority
  arrival first; Leave at = boarding at or after the chosen time, earliest boarding first; Arrive by =
  boarding at or after now and Port Authority arrival not after the chosen time, latest first.
- **Backup**: OpenRouteService only if FOSSGIS refuses Dale; it needs a sign-up, so Jeff's yes first.

## Tests
- Unit (`tests/unit/nyNow.test.ts`): candidates (pickup only, before PABT, prefilter edge, more than 40
  qualifying stops with departures routed in batches of 40 up to the 80-stop cap, a far stop that is
  the only catchable one for a bus still offered under the cap, over 80 keeps every line and shows the
  notice, stops with no departure anywhere in the loaded schedule not routed while a stop served only in the morning is routed during a late-night search (so a switch to a 7:30 am Leave at finds it with no new request, and the saved home copy keeps it), a 429, another non-2xx (400) or timeout stops the loop and sends no later batch, a cancellation in batch 1 of a bus split over two batches still leaves it out when batch 2 fails,
  all batches failed gives the full fallback, a new GPS fix mid-loop drops the old
  answers, home times saved only when every batch succeeded, a bus with more than 50 requests split
  across batches and merged before exclusions), ranking in all three modes, the formulas above, the 2-minute
  margin, one card per bus with the tie rule, road-mile 3-mile cut on `driveMeters` (4,800 kept; 4,890, which rounds to 3.0 miles, dropped), Where I am never reuses an earlier fix's road times, live boarding after a scheduled arrival (arrival unknown, no Total, placed last, left out of Arrive by, also in the fallback), Leave at 1:30 asked during the second 1 am hour rolls to tomorrow, a bus scheduled 11:55 pm and predicted 12:15 am is found by a 12:05 am Now search (lookback) while a lookback bus with no live time is not, more than 50 live requests split into batches with a cancellation and a changed boarding time in a later batch both applied, all stops of one bus in the same batch, a bus cancelled at one stop left out even when another of its stops has no answer, a bus passed at an upstream stop still offered at a catchable downstream stop, a bus boarding-skipped at one stop still offered at another, a destination-skipped bus left out at every stop, a scheduled boarding with an earlier live Port Authority arrival leaving out only that stop while the same bus still shows from another stop with a live boarding time (and the reverse, live boarding after a scheduled arrival, shown with arrival unknown), two stops of one bus from different date queries both kept until the one-card-per-bus step, one failed batch leaving only its own buses scheduled, a slow refresh that skips the next tick, a mode switch mid-loop whose late answers are dropped (old generation), a Leave at window 3 hours ahead with no lookback requests, mode and time switches and live ticks post no new road-times request, each left-out evidence
  kind, mixed evidence both ways (live boarding with scheduled PABT; scheduled boarding with live PABT from a `no-prediction` result, each clock labeled on its own), a trip after midnight from the previous service
  day, a Now search at 11:00 pm that finds a 12:30 am bus (window crosses midnight), a Leave at or Arrive by time that rolls over to tomorrow, a Leave at time of 2:45 am on the spring-forward day (exactly 3:45 am EDT) and 1:30 am on the fall-back day (the first, EDT), failure fallback (no Total time, order in each mode, Where I am never uses the saved home copy).
- Worker (`tests/worker/roadTimes.test.ts`): CORS preflight 204 and the allow-origin header on 200, 4xx and 5xx; 403 with no Origin; 400 (NaN, outside the box, 0 or 41 stops, duplicate id),
  403 wrong origin, 405 GET, 413 over 8 KB, 429 per-IP and a 2nd waiter at the gate; FOSSGIS fetches made from the Durable Object; OSRM URL has lon,lat order,
  `sources=0`, `destinations`, annotations; foot call only for stops ≤ 1.5 miles and ≥ 1.1 s after the
  car call; null car → stop dropped; null or failed foot → `walkMin: null`; one request holds the gate
  for both calls; 504 when the deadline would pass; disconnect leaves the queue; User-Agent/Referer
  sent, `ROUTING_BASE_URL` used, `ROUTING_CONTACT` unset leaves no blank; FOSSGIS error → 503 with no
  coordinates in the body or logs (spy on `console`); nothing written to R2, KV or Durable Object
  storage.
- e2e (Pixel 7, mocked `/v1/road-times` and live feed): en and es, 390 px, sign and drive line fit,
  Fastest tag on the shortest Total (also when it is not the first card, in Leave at and Arrive by), every catchable bus listed (more than 15 in the window, none cut), Fastest moves when its line is unchecked, a long Spanish source line wraps under the sign without clipping, Live GPS with age opens bus check and the card also shows the prediction's source and age line (es too), a scheduled boarding with a live Port Authority arrival shows the source and age line, an all-scheduled card shows none, a live prediction with no vehicle position shows no Live GPS button and shows "Prediction by NJ Transit Ns ago" (es too), never "Scheduled", "scheduled" / "programado" word on mixed evidence in both directions (en and es), failure banner
  and "Travel time unknown" cards, saved home times with date, GPS denied message, `VITE_NY_NOW` unset
  keeps "Other ways".
- Sensitivity: in a scratch copy, break the 2-minute margin, the 3-mile cut and the lon,lat order once
  each; the tests must fail.

## Design check
The v11 mock-up is approved. Before the PR leaves draft, a fresh helper that never saw the code
reviews real screenshots (390 px, English and Spanish, enlarged text, keyboard) against the Drive
mock-up; real findings fixed and listed in the PR. Jeff is told about the changes from v11: the
"scheduled" word on mixed cards, Fastest on the shortest Total time (not always the first card), and
the prediction source and age line on every live card (with or without Live GPS), and the
"Some nearby stops could not be checked" notice.

## Release
Codex builds (one task, tests above as acceptance). Reviews per the rules (risky: two outside
reviewers). The Worker deploy and turning on `VITE_NY_NOW` for riders wait on Jeff's OK; deploys keep
the backfill lease rule (no deploy while the backfill runs).

## Checked before building (Dec 4, 2026)
- FOSSGIS OSRM public server (routing.openstreetmap.de, terms at /about.html): free, no account; runs
  OSRM ([Project-OSRM/osrm-backend](https://github.com/Project-OSRM/osrm-backend), BSD-2-Clause,
  v26.11.0 released Nov 1, 2026, maintained). Already returns real road miles and minutes in the mock.
  Used. Council of AI, all three seats, no dissent (case DALE-ROUTING-20261204).
- OpenRouteService ([GIScience/openrouteservice](https://github.com/GIScience/openrouteservice),
  GPL-3.0, v10.1.1 Nov 18, 2026, maintained): hosted free tier needs a sign-up and key. Backup only.
- Google Distance Matrix / Mapbox Matrix: need an account with a card on file. Not used.
- Self-hosted OSRM or [Valhalla](https://github.com/valhalla/valhalla) (3.9.3 Nov 17, 2026,
  maintained; GitHub shows its license as unrecognized, not checked further): no third party sees
  location, but a server to run and keep current. Not used.
- Map data: OpenStreetMap, ODbL; attribution in the footnote.
