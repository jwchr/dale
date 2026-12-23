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
   reviews; owner's "deploy"). The Stats tally already takes every statewide vehicle row on each 30-second poll and
   keeps each vehicle's last place (`worker/stats-tally.ts`, `fixes`). Serve those:
   `{ v: 1, source, receivedAt, vehicles: [{ key, kind, route, lat, lon, at }] }`. `key` is an opaque value that stays
   the same for one vehicle through a service day so the app can glide it, and is never the vehicle number. `kind` is
   `bus` or `lightrail` (the same rows carry Newark Light Rail, Hudson-Bergen and River Line). Only saved positions, no
   extra NJ Transit request, nothing older than the live limit, a size cap, short cache so many riders cost one read.
2. **App: Live map screen.** One MapLibre layer for all dots, colored by kind, route label when zoomed in. Opens on
   Bergen County and North Jersey; zooming out shows the state. Between reports each dot glides from its last place
   toward the new one and keeps its last measured speed and direction until the next report (D114), for at most the
   live limit; then it is removed. A rough picture goes to the owner before the PR is ready.
3. **Commuter trains.** Check a real saved `rail-getVehiclePositions` answer first and list its fields (the last answer
   held 58 records; fields not opened yet). Then add them to `/v1/fleet` as `kind: train` the same way.

## Ways this can fail, and the answer

- A train or bus stops reporting: its dot is removed at the live limit; it is never moved by guesswork.
- NJ Transit sends no answer: no dots and no count line, never yesterday's positions.
- Too many dots on a phone: one map layer for all dots (no per-dot elements), labels only when zoomed in.
- Request limits: no new NJ Transit requests; riders read the Worker's saved copy, so the 40,000 a day cap is untouched.
- Privacy: no vehicle numbers, no rider location sent to the Worker.

## Tests

Unit tests for the trains summary (old, future-dated, malformed and duplicate reports left out), Worker tests that the
endpoint never triggers an NJ Transit request, and Playwright tests for dots, count line and the no-answer case. Each
new test is shown to fail on a planted wrong result.

## Checked before building

- MapLibre GL (already in the app, BSD-3-Clause) draws thousands of points in one GeoJSON layer; no new library.
- GTFS-Realtime bindings already in the Worker decode the train feed; no custom parser.
- NJ Transit is the primary source for both feeds; no reseller.
