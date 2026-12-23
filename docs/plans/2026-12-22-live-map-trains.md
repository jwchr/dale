# Live map: every bus and train, moving (plan)

Status: plan only. Nothing here is built. Owner's words (Dec 22, 2026, about 7 PM ET): "I want to see like the live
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

## Steps, each a small PR

1. **Check a real saved train-positions answer first.** Open one from the archive and list its fields (does every train
   carry a position, a train number, a line, a time). The plan below changes if a field is missing. Not checked yet.
2. **Worker: `/v1/trains`** (risky: live-feed change and Worker deploy; two outside reviews; owner's "deploy").
   Keep the newest decoded train positions in memory beside the bus ones and serve
   `{ v: 1, source, receivedAt, trains: [{ line, train, lat, lon, observedAt }] }`. Same limits as D111: only saved
   positions, no extra NJ Transit request, nothing older than the live limit, nothing guessed, a size cap.
3. **App: trains on the trip map**, drawn apart from buses (shape and color), with source and age in the count line.
4. **Whole-system view.** Today's bus list covers Dale's routes only. Showing every bus in the state (about 1,000 at
   rush hour by the Stats page) needs a wider bus list from the Worker and a map that stays fast with that many dots.
   This is a new screen, so it waits for the owner's yes on a rough picture and on where it opens from.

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
