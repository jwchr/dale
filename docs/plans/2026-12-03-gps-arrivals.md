# Arrivals from GPS position (December 3, 2026)

Owner request (Jeff, Dec 3, 2026, after "Not enough days yet" on the history page and no actual times
in the buses-that-left list: "I authorize those things"). Risky: history collection and a Worker deploy.

## Problem, as measured
- Live `/v1/collection` → `arrivalConfidence`: 33,035 folds, **0 arrivals**, 0 cells, failures 0.
- Arrivals today come only from a vehicle report with `currentStatus = STOPPED_AT` and a stop
  (`worker/normalize.ts` `stopCall`). Live `/v1/live` observations for 9 buses on the road had none;
  a 5-minute poll of 60 trips is recorded in the PR. `docs/RIDER_RELEASE_AUDIT.md` already listed
  "whether NJ Transit actually supplies STOPPED_AT" as unmeasured. Treat it as absent.
- The same gap blanks actual times in the buses-that-left list (`src/domain/earlierBuses.ts`).

## What changes
1. **Derive a stop pass from GPS position** (pure TypeScript, `src/domain/gpsArrivals.ts`, unit tests):
   for one trip's fixes in time order, project each onto the trip's stop line with the app's existing
   `progressAlong`/`fixPosition` rules (off-route and accuracy limits unchanged). A stop counts as
   reached when a fix is within `AT_STOP_M` of it at the matching position (`stopReached`), or when
   two consecutive fixes no more than 3 minutes apart bracket it; then the time is interpolated by
   distance and labeled "GPS estimate". Port Authority counts at the first fix inside the terminal stop
   radius. Never inferred: a bus that stops reporting, a gap over 3 minutes, a fix that moves backward
   more than the doubling-back allowance, or a fix older than the live age limit.
2. **Feed it to the existing consumers**: `deriveArrivals` (history cells) and the earlier-buses
   projection take GPS-derived events next to STOPPED_AT events, with `kind: 'gps-pass'` so the UI can
   say "about" and the source/age stay visible. Continuity state per trip keeps the last fix
   (position, time), bounded like today's `MAX_CONTINUITY`.
   Changed Dec 26, 2026: the state is kept per trip and bus. On 700 saves of Thursday, Dec 17, 230 of
   1,428 trips were reported by more than one bus, most of them for a minute. Mixing their fixes lost
   541 of the main buses' 5,358 passes on those trips and moved 141 by more than a minute; following
   each bus by itself and counting the first at each stop lost none. Letting the first bus own the
   trip lost 553, so that rule was tried and dropped.
   Also changed Dec 26, 2026: a position counts only once the bus can be on that trip's run. NJ Transit
   reports a bus under its next trip while it still waits at the last stop or finishes the run before,
   so inbound buses "reached" Port Authority up to three hours early, and their real run was then
   refused as already done. Now nothing counts from more than 3 minutes before the first scheduled
   departure, nor at the last stop in the first half of the scheduled run. On the same 700 saves,
   passes went from 41,571 to 50,125; those over 30 minutes early went from 553 to 0, and trips with
   three or more passes near their time from 977 to 1,265 of 1,428.
3. **Backfill**: the archived history batches (since Nov 8) already keep lat/lon for Dale's routes.
   The existing `ARRIVAL_BACKFILL` replay runs the same derivation, dry-run first, then apply, inside
   its current read and write budgets. No raw-archive reads, no new storage, no new vendor.
   Today `batchSamples` in `worker/arrival-confidence.ts` (used by the live fold and by
   `worker/arrival-backfill.ts`) sets every lat/lon to 0, so it must keep the batch's coordinates,
   dropping only non-finite or out-of-range ones. A synthetic batch is run through `batchSamples`
   into the fold and through the backfill replay, and must produce a GPS arrival, so the wiring is
   tested and not only the pure derivation (Codex review, Dec 3, 2026).
4. **Earlier buses**: turn on `EARLIER_BUSES=public` at the same deploy so the list shows actual
   times and minutes late at the rider's stop and at Port Authority.

## Checked before building (Dec 3, 2026)
- TransitClock (github.com/TheTransitClock/transitime): turns raw vehicle positions into arrival
  times, the closest match. GPL-3.0, Java server with its own database, last push July 2024. Not used:
  it cannot run in a Cloudflare Worker, and running a separate server is new hosting.
- OneBusAway application modules (github.com/OneBusAway/onebusaway-application-modules): maintained
  (pushed Nov 2026), Java, license not stated by GitHub; it hands arrival detection to TransitClock. Not used.
- TransitCast (github.com/TrendingTechnology/transitcast): GTFS-RT positions to stop-to-stop times,
  MPL-2.0, Go, last change 2021. Not used: unmaintained and a separate server.
- Turf.js (github.com/Turfjs/turf): MIT, maintained (pushed Dec 2026), point-on-line math. Not used:
  Dale already has `progressAlong`/`fixPosition` with tests for the same projection, so no new package.
- Result: build the small pure derivation on Dale's existing projection code (about 150 lines).

## Checks
- Unit: synthetic trips (stop hit, bracketed pass, 4-minute gap = unknown, doubling-back street,
  bus that stops reporting, Port Authority loop). Mutation: a wrong interpolation fails a test.
- Measurement: archived batches from before this deploy hold no predictions (`tripChanges[].predictions`
  is written only while `EARLIER_BUSES` is on), and this plan reads no raw archive, so the comparison
  is prospective: on the first full weekday after the deploy, compare GPS-pass times against NJ
  Transit's own prediction for the same trip and stop from the last batch before the pass; report
  median and 90th-percentile difference in minutes on the PR and in HANDOFF. If the median is over
  2 minutes or the 90th percentile over 5, turn GPS passes off in the display (same flag, no deploy of
  new code) until fixed. Every GPS result is labeled an estimate, never "exact" (Codex review, Dec 3, 2026).
- Live after deploy: `arrivalConfidence.arrivals` rises within an hour; history page shows days once
  5 samples exist; buses-that-left shows actual times. Health watcher alerts on any state change.

## Not in scope
Rail, other routes' public display, any change to collection cadence or request budget.
