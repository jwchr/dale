# Live map: every bus and train, moving (plan)

Status: plan. The owner approved building it (D114 below); nothing here is built yet. Owner's words (Dec 22, 2026, about 7 PM ET): "I want to see like the live
view of all the buses and trains, just like that app I showed you."

## What the rider gets

One map that shows every reporting bus and train as a moving dot, with its route or line, so the rider can see the
whole system at a glance and tap a dot to see what it is.

## What exists today

- `/v1/buses` (D111, live): the newest position of each reporting bus on Dale's own routes, at most 300, no vehicle
  numbers, from positions the Worker already saved. PR #507 draws these as dots on the trip map.
- The Worker already asks NJ Transit for train positions every 30 seconds (`rail-getVehiclePositions`,
  `worker/rail-gtfsrt.ts`) and saves the raw answer to the private archive. Nothing reads them back out for riders.
- No endpoint serves train positions. `/v1/rail` serves station boards only.

## Owner's answer (D114, Dec 22, 2026, about 7:45 PM ET)

"You can make the map. We can just do North Jersey or Bergen County, then like let the zoom out to North Jersey and
then statewide, and let's just see all the cool moving shit all around." And: "With fluid movement, estimating between
points in the absence of GPS."

## Steps, each a small PR

1. **Worker: `/v1/fleet`, every reporting bus in the state** (risky: live-feed change and Worker deploy; two outside
   reviews; owner's "deploy"). The Stats tally already takes every statewide vehicle row on each 30-second poll
   (`worker/stats-tally.ts`). It now also stores each vehicle's route with its last place, saves both in the private
   checkpoint and restores them; rows the tally classes as rail (`isRailLocation`, kept out of every Stats number) are
   remembered in a separate short list for this endpoint only and served as `kind: lightrail`. A light rail car the
   feed does not carry is simply not shown. A row is served as `kind: bus` only when it is a bus by the same rule every
   Stats number already uses (not `isRailLocation`) and it carries a route; a row with no route is not published
   (owner to confirm before the app PR opens: Stats counts those rows as buses, so the map can show fewer buses than
   Stats counts; the alternative is to show them as buses with no route label).
   The feed gives no other field that tells a bus from a rail car, so the Stats rule is the one rule for both. Shape:
   `{ v: 1, source, receivedAt, sourceAt, vehicles: [{ key, kind, route, lat, lon, at }] }`; `source` names the
   BUSDV2 feed. Only saved positions, no extra NJ Transit request, nothing older than the live limit, a size cap,
   short cache so many riders cost one read.
   **Public-data exception needed before deploy.** `key` is a keyed hash that stays the same for one vehicle through
   one service day so the app can glide it; it is never the vehicle number and changes at 3 AM. It still lets a
   caller follow one unnamed vehicle for a day, and the endpoint makes single-vehicle positions statewide public,
   which goes past D111 (Dale's routes only) and the "no vehicle IDs in any public endpoint" review rule. The Worker
   change deploys only after the owner says yes to exactly that, recorded as its own decision.
2. **App: Live map screen.** One MapLibre layer for all dots, colored by kind, route label when zoomed in. Opens on
   Bergen County and North Jersey; zooming out shows the state. Between reports each dot glides from its last place
   toward the new one and keeps its last measured speed and direction until the next report (D114), for at most the
   live limit; then it is removed. One line on the screen always shows the source (NJ Transit), the time of the newest
   report, and that movement between reports is an estimate. Tapping a dot shows that vehicle's route, the source, and
   how long ago NJ Transit's answer that carried it arrived (`at` is that answer's time; the bus feed rows the Worker
   reads carry no time of their own, so the screen says "NJ Transit update N seconds ago", never "reported"). Order: a rough version made in the app is shown to the
   owner first; the pull request opens only after his yes or his change.
   **Look (owner, Dec 22 and 23, D116):** not flat dots. Zoomed out, each vehicle is a round badge with its route
   number. Zoomed in, the map is a light 3D city and each bus is a small 3D bus in NJ Transit's colors (no logo or
   lettering); a light rail car keeps its own color. Tapping a vehicle puts the camera close behind it, turning as
   it turns, with a panel that shows the route, the source and age line above, its speed measured between its last
   two different reported positions ("Speed not measured yet" until there are two), and a "Stop following" button.
   Only vehicles on screen get a 3D body. The reference is the subway map at subwaze.io that the owner showed.
   Numbers: the live limit is 120 seconds (the same as `/v1/fleet`). A vehicle seen for the first time stands still.
   Speed is measured only between two different positions, over the time from when the first was first seen to when
   the second was first seen, so an answer that repeats a position never inflates it. A measured speed over 80 mph, or
   positions more than 3 minutes apart, give no speed (the dot stands still). A dot keeps moving for at most 60 seconds
   past its last new position. The count line is the top line of the screen: how many buses and how many light rail
   cars are in the current answer statewide (vehicles with a route only), with the source and the newest report time.
3. **Commuter trains.** Check a real saved `rail-getVehiclePositions` answer first and list its fields (the last answer
   held 58 records; fields not opened yet). Then add them to `/v1/fleet` as `kind: train`. Trains come from a different feed, so before this step is built the
   packet names the source for each kind (not one top-level `source` for all). That is a new packet shape, so it is
   served as `v: 2` at a new path; `/v1/fleet` keeps answering in today's shape, without trains, so a phone still
   running the older cached app keeps its map. The same check of the saved answer also says whether the rail feed
   carries light rail cars; if it does, the rail feed is the one source for them and the BUSDV2 light rail rows are
   left out, so no car is drawn twice.

## Ways this can fail, and the answer

- A train or bus stops reporting: its dot glides only until the live limit (D114), then it is removed.
- NJ Transit sends no answer: no dots and no count line, never yesterday's positions.
- Too many dots on a phone: one map layer for all dots (no per-dot elements), labels only when zoomed in.
- Request limits: no new NJ Transit requests; riders read the Worker's saved copy, so the 40,000 a day cap is untouched.
- Privacy: no vehicle numbers, no rider location sent to the Worker.

## Tests

Unit tests for `/v1/fleet` (position age, size cap, key change at 3 AM, no vehicle number in the answer) and for the
glide math (first sighting stands still, repeated position, speed cap, 60-second and 120-second limits). Unit tests
for the trains summary (old, future-dated, malformed and duplicate reports left out), Worker tests that the
endpoint never triggers an NJ Transit request, and Playwright tests for dots, count line and the no-answer case. Each
new test is shown to fail on a planted wrong result.

## Checked before building

- MapLibre GL (already in the app, BSD-3-Clause) draws thousands of points in one GeoJSON layer; no new library.
- GTFS-Realtime bindings already in the Worker decode the train feed; no custom parser.
- NJ Transit is the primary source for both feeds; no reseller.
