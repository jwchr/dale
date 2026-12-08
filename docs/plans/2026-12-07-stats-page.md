# Plan: Stats page with real numbers

Owner decision: Jeff, Dec 7, 2026, after seeing the Stats mock-up: "just get the version with the usable stats on my
phone or online or wahtever", then picked "Real Stats page" and said "GET going sir" (D100).

## What the rider sees
A "See stats" button beside "See recorded data" in Settings → Data source opens the Stats section, laid out like the
approved mock-up (`StatsMock.tsx`, not merged). Every number shows its source and age; a number Dale does not have
says "Not available yet", never a guess. English and Spanish, 12-hour times, Eastern time.

1. **On the road now**: buses reporting GPS in the last poll, for All NJ Transit, North Jersey, Bergen County and
   your lines. In sections 1 and 4 "your lines" means GPS route numbers 163, 164, 165 and 166 exactly, and the label
   says so; 165T rows are not counted there (section 5 includes 165T because Transit Trouble already does).
2. **Today by hour**: distinct buses seen each clock hour, with a region switch and the busiest hour. The service day
   has 24 hour buckets, 3 AM to 2 AM. The chart draws 5 AM up to the current hour, so after midnight it also shows
   12, 1 and 2 AM; buses seen 3 to 4:59 AM count in the day's totals but get no bar, and from 3 to 4:59 AM (before
   the new day's first bar) the chart says "Not available yet". The busiest hour is picked from the drawn bars. On the fall-back night both 1 AM hours are
   one bar (each bus counted once across them); on the spring-forward night the 2 AM bar is empty.
3. **Miles today**: GPS miles driven by reporting buses, for All NJ Transit and North Jersey, with the mock's fun
   comparisons and the note "Estimate from GPS readings about 30 seconds apart".
4. **Today so far**: most buses reporting at once (with time), first and last bus seen on your lines (163 to 166,
   as in section 1). First and last seen are stored and returned as times only, never with a bus ID or position.
   When only one bus has run on a route, its time is still that public bus's own time, which NJ Transit already
   publishes live; it carries nothing about riders.
5. **Your lines yesterday** (or "on <date>" from midnight to 3 AM, see Service day): per route, bus runs checked, 5+ and 10+ minutes late, worst delay, rush vs other share.
   Transit Trouble adds route 166 with #428 (method 2, Dec 2026); any route with no measured day says "Not available yet".
   Transit Trouble's day coverage comes along: a `partial` day shows "Partial day: some GPS readings missing" under the
   section, a `missing` day shows "Not available yet" for every route.
6. **Ghost buses**: the last finished day's "No GPS detected" count (labeled with its date) and 7-day scheduled vs
   ran, from the ghost rollups (#428). Rollups are written only for finished days, so there is no count for today.
   The four rollup buckets are shown as separate rows (ran with GPS, GPS but never left, on the board with no GPS,
   neither); "GPS but never left" is never counted as missing. The 7-day table appears only when all 7 daily rollups
   exist; with fewer it says "Not available yet". A day the rollup flags as partial (coverage gap or unknown GPS)
   is labeled partial.
7. **Records**: busiest day and most miles, counting since the first stats day; worst delay ever, labeled with the
   date Transit Trouble started counting (its own start, which can be earlier).

## Where the numbers come from
- Sections 1 to 4: the statewide NJ Transit `getVehicleLocations` (BUS) answer the Worker already polls about every
  30 seconds for history. A new pure reducer (`worker/stats-tally.ts`) reads each answer's VehicleID, VehicleLat,
  VehicleLong and VehicleRoute, the same fields `busDvCoverage` already counts. Rows with no fix, a 0,0 fix or a
  non-numeric route on a non-numeric vehicle (rail) are skipped, as there.
- Miles: straight-line (haversine, Earth radius 6,371 km) distance in statute miles between a vehicle's last two
  fixes, using Dale's existing `distanceM` (src/domain/direction.ts), only when they are 10 seconds to 3 minutes apart and imply
  under 70 mph; anything else starts a new segment. Credited to the region of the newer fix.
- Regions: All NJ Transit is every reporting bus (some are in New York). North Jersey is Bergen, Essex, Hudson,
  Morris, Passaic, Sussex, Union and Warren counties. Counties come from US Census cartographic boundary polygons
  (public domain), simplified and committed as a small static file. Until that file is added (download needs Jeff's
  OK), North Jersey and Bergen are returned as null, never 0, and their tiles say "Not available yet". Each fix is
  checked against a county's bounding box before the polygon test, so the per-poll cost stays small (about 2,500
  fixes, 8 counties); the Worker runs on Workers Paid (D85) with its default 30-second CPU limit per request.
- Service day: 3 AM to 3 AM Eastern, so a 1 AM bus counts on the evening it belongs to. This applies only to the
  GPS counts (sections 1 to 4 and the busiest-day and most-miles records). Sections 5 and 6 keep the days their
  sources already use and always show that date ("Data for Dec 6, 2026"), so the two day rules are never mixed in one
  number: Transit Trouble puts each stop reading in the Eastern calendar day it was observed (midnight to midnight),
  so a Friday trip seen at 12:35 AM Saturday is in Saturday's row; the ghost rollup keys each trip by its scheduled
  date. Section 5 reads the day before the current 3 AM service day, the newest Transit Trouble day that is finished.
  Its heading says "yesterday" only when that is the previous calendar date; from midnight to 3 AM it is two calendar
  days back, so the heading names the date instead ("Your lines on Sun, Dec 6").
- Section 5: the existing Transit Trouble days (`dale_trouble_days`, rush groups) for that day, routes 163, 164,
  165, 165T and 166 (166 from #428 on). Transit Trouble counts each bus once per group (route, direction, day type) and
  per rush or other hours, so one bus that runs both ways, or in and out of rush hour, counts more than once. The page
  therefore says "Bus runs checked" with the note "A bus counts once for each direction, in rush hour and in other
  hours", never "buses", and adds the 5+ and 10+ minute counts the same way. A distinct-bus count per route would
  need Transit Trouble to keep a new private set and is not in this plan.
- Section 6: the newest ghost rollups in R2 (`rollups/v1/<date>.json`) from #428, always finished days. One request
  reads at most 9 dates, today and the 8 days before it. Today never has a rollup, so the newest is yesterday's or,
  before that is written, the day before's; if neither exists there is no ghost section. Then it reads the 7 days
  ending on that newest rollup, which at most reaches 8 days back. The result is cached in memory for 15 minutes, so
  most page opens read nothing from R2.
- Section 7: busiest day and most miles from the stats day rows below; worst delay from Transit Trouble running
  totals, shown with Transit Trouble's start date.

## Storage and limits
- In memory per poll; saved to Durable Object storage key `stats-v1` at most every 5 minutes (about 290 writes a
  day), only through `reserveSpareWrites`, so stats never take writes from raw history (D84). If refused, the next
  save carries the totals.
- Checkpoint size: the stats code lives in the BusFeed Durable Object, which is SQLite-backed
  (`new_sqlite_classes: ["BusFeed"]` in worker/wrangler.jsonc), where one key plus value may be up to 8 MB (the
  128 KiB limit applies only to the older KV-backed Durable Objects). The checkpoint holds the public totals, pending
  day rows and, per region, the miles and the hour and day ID sets: about 3,000 short IDs x 4 regions x 2 sets, well
  under 200 KB. A failed put is caught and the next save retries with the totals still in memory.
- Write counts, each reserved separately: 1 write the first time the `dale_stats_days` table is created, 1 per
  pending day row inserted (in their own transaction), and 1 for the `stats-v1` checkpoint put. The insert and the
  checkpoint are separate operations, so neither can use the other's reservation.
- Gaps are shown, not hidden: the Worker polls about every 30 seconds, so a gap is any stretch of more than 2 minutes
  (about four missed polls) with no counted answer: two counted answers more than 2 minutes apart, 3 AM to the day's
  first answer, or its last answer to 3 AM. The day is then marked incomplete with the missing span, and the page says
  "Partial day: missing 3:10 to 3:45 PM" next to the hourly chart, miles and that day's records. Partial days never
  set the busiest-day or most-miles record. Apart from restarts (below), replaying archived answers to fill gaps is
  not in this plan; a poll that failed has no archived answer anyway.
- Only stored answers are counted: day totals (hourly counts, miles, peaks, first and last answer, distinct sets)
  take a BUS answer only once the original `busdv-poll` bundle holding it is verified in R2. The raw archive's
  existing `onAccepted` hook is not enough, because it fires when a bundle is admitted to the pending list, before its
  upload (`worker/raw-archive.ts`, the `admitted` branch); the build adds a `onStored` callback fired right after
  `putOriginal` verifies the original, in the same poll, and attaches it to the bundle in `worker/busdv-archive.ts`.
  So everything counted is already in R2 and a restart can always recover it. An answer that is not stored in its own
  poll (raw saving off or paused, a failed upload, or one uploaded later from the pending list) is not counted live
  and falls under the gap rule above; catch-up after a restart may still find it. "On the road now" stays live from
  the newest answer, since it is not part of any day total.
- Restarts: answers counted after the last successful save are lost with the memory, so after a restart, before it
  counts anything new, the Worker catches up from R2. It lists `raw/v1/<UTC date>/busdv-poll/`
  (`worker/busdv-archive.ts`). Each bundle holds one collection cycle's answers and its key time is the newest entry's
  receive time, so the first list starts 3 minutes before the checkpoint's last answer time, each later list uses
  `startAfter` the last key read, and listing follows the UTC date prefix across midnight. From each bundle it takes
  only entries with method `getVehicleLocations`, mode `BUS` and status `ok`, in order of their own `receivedAt`, and
  counts each one after the checkpoint's last answer time exactly as live counting would; entries at or before that
  time are never counted again, and the distinct-bus sets come from the checkpoint, so each bus still counts once.
  There is no time limit: catch-up runs in bounded steps (the Transit Trouble replay pattern in
  `worker/transit-trouble-archive.ts`, at most 32 reads per 5-second step, each step a separate alarm, saving a
  checkpoint between steps), so no single step runs long or holds more than 32 bundles in memory. A day of downtime
  is about 2,900 bundles, so about 8 minutes of catch-up, far inside R2's free monthly operations; catch-up writes
  only the checkpoint. While catching up, the Worker does not count stored answers live; it only keeps the receive
  time of the newest one it was told about (one number). Catch-up ends at the end of a step whose list found nothing
  after the last counted answer and that newest stored time is not after it; otherwise it takes another step,
  because that answer is already in R2. From then on stored answers strictly after the last counted one are counted
  live, so nothing is counted twice or out of order and nothing waits in memory. Catch-up that crosses 3 AM rolls the
  day over as live polling does, so whether the checkpoint's day has ended is decided during catch-up, not when the
  checkpoint loads. A failed R2 list or read is retried on the next step; only answers truly missing from R2 leave a
  gap, and over 2 minutes the day is partial. Until catch-up ends, `/v1/stats` returns today's section as not ready,
  and the page shows the existing "Not available yet" for today; finished days and records are unaffected.
- Miles across a restart: the last fix of each bus is kept only in memory, never saved, so no locations are stored.
  Catch-up first reads the archived entries from the 3 minutes before the checkpoint's last answer time (the longest
  gap a mile segment can span) only to restore each bus's newest fix at or before that time; they are not counted
  again, so miles continue across the restart. If any of those bundles cannot be read, each bus with no restored fix
  starts a new segment and the service day of the first answer counted after the checkpoint is marked partial, so it
  cannot set a record.
- Distinct counts: each region (All NJ Transit, North Jersey, Bergen, your lines) keeps its own private set of
  vehicle IDs for the current hour and for the whole service day (in the checkpoint only, never in the endpoint), so
  the hourly and daily totals both count each bus once. About 3,000 IDs a day; the hour set clears when the hour
  bucket changes and the day set at 3 AM. Past hours keep only a number. No locations are stored by the stats code.
- Day rows: each finished service day becomes one row in SQLite
  `dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID`, kept forever. `body` is JSON:
  `{date, partial, regions: {nj, north, bergen, lines}}`, where each region is `{peak, peakAt, miles, distinct}` or
  null when that region has no polygons yet; `partial` is 1 when the day had a gap. Busiest day is the highest
  `regions.nj.distinct` and most miles the highest `regions.nj.miles`, both only over rows with `partial = 0`.
- Finished-day row: when a day ends, its totals (a few numbers, no IDs) become a pending row kept in memory and in
  the `stats-v1` checkpoint. Every save retries pending rows in one transaction (`ON CONFLICT DO NOTHING`, so a
  replay after a crash cannot double count) and drops them only after the insert commits. A refused or failed
  write at the rollover therefore loses nothing; the distinct-bus sets are not needed once the counts are taken.
  If the Worker restarts before either the insert or a checkpoint holding the pending row succeeds, the checkpoint it
  loads still holds that day's totals as of its last save, and replay (Restarts, above) counts the rest of that day's
  archived answers up to 3 AM during catch-up before rolling over. The finished day then joins any pending rows already in the
  checkpoint (one per day, never replacing another day's row) and is partial only if a gap remains. `ON CONFLICT DO
  NOTHING` keeps a replayed insert from counting a day twice.

## Endpoint and privacy
New `GET /v1/stats`, same CORS and headers as `/v1/status`, cached about 60 seconds. It returns only totals and times:
no vehicle IDs, positions, trip IDs or rider data. That makes these counts readable by anyone who finds the URL, like
`/v1/transit-trouble` already is. They describe public buses, not riders. The alternative, an owner token in the
browser, would put a secret on the phone, so it is not used. Going live needs a Worker deploy, which waits for
Jeff's OK; until then the page says "Stats are not turned on yet".

Each part of the answer carries its own date or time: `sourceAt` (when the Worker received the last counted GPS
answer, not a per-bus reading time) for sections 1 to 4,
`yesterday.date` for section 5, `ghost.through` for section 6, and `records.since` plus `records.worstDelay.sourceAt`
for section 7. When `sourceAt` is more than 5 minutes old the page shows a stale warning above the live sections; it measures how
old the last counted answer is.
The stats code writes no logs, so the checkpoint and its IDs never reach Worker logs.

## Not in this plan
The "Data and limits" mock-up (Cloudflare limits) is a separate decision for Jeff. Rail stats, maps and per-bus
detail are not included.

## Tests
Reducer: distinct counts per hour, peak, miles with jump and speed caps, service-day rollover at 3 AM including DST
days, region assignment with a fixture polygon, rail and 0,0 rows skipped. Endpoint: shape has no IDs or positions,
CORS like `/v1/status`, write refusal keeps totals, an answer not stored in R2 in its own poll (including one admitted to
the archive's pending list but not yet uploaded) is not counted and shows as a gap, every answer counted before a restart is recovered by catch-up (same totals and miles as an uninterrupted run,
including an answer counted seconds before the restart), a bundle whose key time is later than its entries' times
is still found and its entries counted by their own times, rail modes and non-`getVehicleLocations` entries in a
bundle are skipped, an answer at or before the checkpoint's last answer is not counted again, catch-up across the UTC
midnight prefix, a catch-up longer than 30 minutes recovers fully in bounded steps, a failed R2 read is retried and
does not leave a gap once it succeeds, archived answers missing for over 2 minutes mark the day incomplete with the
right span, a stored answer that arrives while catch-up is listing is counted once (by catch-up, not live), `/v1/stats`
reports today as not ready until catch-up ends, a bus missing from the checkpoint-time answer but seen 2 minutes
earlier keeps its miles segment, a restart across 3 AM with the row
and checkpoint both refused catches up to 3 AM and keeps the finished day as one row beside an earlier pending row,
a replayed insert does not double count, a bus seen in two hours counts once for the day. UI: e2e on Pixel 7 in English and Spanish, "not turned on" and
"not available yet" states, enlarged text, keyboard.
