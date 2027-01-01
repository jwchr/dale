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
   one bar (each bus counted once across them); on the spring-forward night the 2 AM bar is empty. A note under
   the chart says "Days run 3 AM to 3 AM" in English and Spanish.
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
  non-numeric route on a non-numeric vehicle (rail) are skipped. `busDvCoverage` counts all of them (it leaves only
  no-fix and 0,0 rows out of its map range), so the new reducer must apply these exclusions itself.
- Miles: straight-line (haversine, Earth radius 6,371 km) distance in statute miles between a vehicle's last two
  fixes, using Dale's existing `distanceM` (src/domain/direction.ts), only when they are 10 seconds to 3 minutes apart and imply
  under 70 mph; anything else starts a new segment. Credited to the region of the newer fix.
- Regions: All NJ Transit is every reporting bus (some are in New York). North Jersey is Bergen, Essex, Hudson,
  Morris, Passaic, Sussex, Union and Warren counties. Counties come from US Census cartographic boundary polygons
  (public domain), simplified and committed as a small static file (the 2024 1:20M county file; Jeff OK'd the download
  Dec 8). At that scale a fix lands in the right county about 98% of the time in Bergen, 99% in Essex, 94% in
  Passaic and 83% in Hudson (the Hudson waterfront is weakest); since Dec 31, 2026 the 1:500,000 file the live map already uses replaces it. It ships in the same release as the stats code, so no counted answer is ever left without a county and no
  day's regional totals can start partway through it (a later boundary update only moves answers between counties,
  it never leaves some uncounted). If the file is ever
  missing, North Jersey and Bergen are returned as null, never 0, and their tiles say "Not available yet". Each fix is
  checked against a county's bounding box before the polygon test, so the per-poll cost stays small (about 2,500
  fixes, 8 counties); the Worker runs on Workers Paid (D85) with its default 30-second CPU limit per request.
- Service day: 3 AM to 3 AM Eastern, so a 1 AM bus counts on the evening it belongs to. This applies only to the
  GPS counts (sections 1 to 4 and the busiest-day and most-miles records). Sections 5 and 6 keep the days their
  sources already use and always show that date ("Data for Dec 6, 2026"), so the two day rules are never mixed in one
  number: Transit Trouble puts each stop reading in the Eastern calendar day it was observed (midnight to midnight),
  so a Friday trip seen at 12:35 AM Saturday is in Saturday's row; the ghost rollup keys each trip by its scheduled
  date. Section 5 reads the day before the current 3 AM service day.
  Its heading says "yesterday" only when that is the previous calendar date; from midnight to 3 AM it is two calendar
  days back, so the heading names the date instead ("Your lines on Sun, Dec 6").
- Section 5: the existing Transit Trouble days (`dale_trouble_days`, rush groups) for that day, routes 163, 164,
  165, 165T and 166 (166 from #428 on). Transit Trouble counts each bus once per group (route, direction, day type) and
  per rush or other hours, so one bus that runs both ways, or in and out of rush hour, counts more than once. The page
  therefore says "Bus runs checked" with the note "A bus counts once for each direction, in rush hour and in other
  hours", never "buses", and adds the 5+ and 10+ minute counts the same way. A distinct-bus count per route would
  need Transit Trouble to keep a new private set and is not in this plan.
  Changed December 24, 2026: that count marked a bus late for the whole day after one late stop (December 19 read 83 of
  93 late). Each trip now counts once, late if any of its stops was, in rush or other hours by its first counted stop.
  The trips are already in the private stop keys, so no new set is stored. The note now says "Each trip counts once, by
  its most delayed stop."
- Section 6: the newest ghost rollups in R2 (`rollups/v1/<date>.json`) from #428, always finished days. One request
  reads at most 9 dates, today and the 8 days before it. Today never has a rollup, so the newest is yesterday's or,
  before that is written, the day before's; if neither exists there is no ghost section. Then it reads the 7 days
  ending on that newest rollup, which at most reaches 8 days back. The result is cached in memory for 15 minutes, so
  most page opens read nothing from R2.
- Section 7: busiest day and most miles from the stats day rows below; worst delay from Transit Trouble running
  totals, shown with Transit Trouble's start date.

## Storage and limits
- Counted and saved together: each poll's BUS answer is folded into a copy of the totals, and the copy is saved to
  Durable Object storage key `stats-v1`, only through `reserveSpareWrites`, so stats never take writes from raw
  history (D84). Only when that put succeeds does the copy replace the totals in memory; if the reservation is refused
  or the put fails, the copy is dropped and that answer is not counted, so it becomes a gap (below). Memory therefore
  never holds a counted answer that is not saved, and a restart loses nothing that was counted. One save per poll is
  about 2,880 puts a day; each reservation also writes its own counter row, so about 5,760 rows written a day, far
  inside the 50 million rows a month that Workers Paid includes for SQLite-backed Durable Objects (Cloudflare
  Durable Objects pricing page). Against Dale's own budget of 1,000,000 writes a UTC day (D84), stats reserve about
  2,880 units a day: on Dec 8, 2026 at 5:31 AM ET `/v1/status` showed 53,461 of 1,000,000 used, and
  `reserveSpareWrites` always leaves 30 writes for every 30-second poll left in the day for collection and raw saving,
  so stats are refused only near the cap, where those answers become gaps. If raw history collection is turned off,
  `reserveSpareWrites` refuses every reservation, so nothing is counted and those hours show as gaps.
- Older answers are ignored: an answer received at or before the saved `sourceAt` (a retried poll, a duplicate or a
  clock step back) is not counted and changes nothing, so it cannot double count, shorten a gap or add a backward
  miles segment.
- Checkpoint size: the stats code lives in the BusFeed Durable Object, which is SQLite-backed
  (`new_sqlite_classes: ["BusFeed"]` in worker/wrangler.jsonc), where one key plus value may be up to 8 MB (the
  128 KiB limit applies only to the older KV-backed Durable Objects). The checkpoint holds the public totals, pending
  day rows and, per region, the miles and the hour and day ID sets: about 3,000 short IDs x 4 regions x 2 sets, well
  under 200 KB. A failed put is caught and only drops that poll's answer, as above.
- Database size: `reserveSpareWrites` checks only the daily write count, not the database size. So before the table
  is created, before each day-row insert and before each `stats-v1` put, the stats code reads
  `storage.sql.databaseSize` and refuses the write when it is not a safe integer or is at or above
  `DATABASE_HEADROOM_BYTES` (450,000,000, the same headroom arrival confidence uses in worker/arrival-confidence.ts),
  well clear of raw history's own 500,000,000-byte guard (`MAX_DATABASE_BYTES` in worker/history-journal.ts). A refused
  write is treated like a refused reservation: that answer is dropped and becomes a gap, so stats can never push raw
  history into `storage-limit`.
- Write counts, each reserved separately: 1 write the first time the `dale_stats_days` table is created, 1 per
  pending day row inserted (in their own transaction), and 1 for the `stats-v1` checkpoint put. The insert and the
  checkpoint are separate operations, so neither can use the other's reservation.
- Gaps are shown, not hidden: the Worker polls about every 30 seconds, so a gap is any stretch of more than 2 minutes
  (about four missed polls) with no counted answer: two counted answers more than 2 minutes apart, 3 AM to the day's
  first answer, or its last answer to 3 AM. The 2-minute test applies to the whole gap between two counted answers,
  before any clipping: 2:59:00 to 3:01:30 AM is a 150-second gap even though each side of 3 AM is under 2 minutes.
  Only a gap that qualifies is then clipped to its service days, so a gap across 3 AM gives the old day its tail and
  the new day its start, and both days are marked. The day is then marked incomplete with the missing span,
  and the page says
  "Partial day: missing 3:10 to 3:45 PM" next to the hourly chart, miles and that day's records. Partial days never
  set the busiest-day or most-miles record. Replaying archived answers to fill gaps is not in this plan.
- Sections 1 to 4 all come from counted answers: "On the road now" is the newest counted answer, so it and the day
  totals share one `sourceAt`, and an answer that was not counted shows nowhere on the page.
- Restarts: the Worker loads `stats-v1`, which holds every answer counted so far, and keeps counting from there. There
  is no replay from R2 and no catch-up.
- Changed Dec 22, 2026: Cloudflare drops an idle Durable Object from memory after about 10 seconds (hibernation), so
  the Worker starts from the saved copy at nearly every 30-second wake. The copy is therefore saved after every counted
  answer (it had been every 5 minutes, which lost most of Dec 21 and 22), and it now also holds each bus's last fix
  (place and time), as a top-level `fixes` list in the saved checkpoint, never inside its `public` part, so miles carry across. The same private storage already holds the raw
  positions (D84). The rest of this bullet describes a copy saved before that change, which has no fixes.
- Miles across a restart: the last fix of each bus is kept only in memory, never saved, so no locations are stored.
  After a restart the first fix of each bus starts a new segment, so the miles between the last answer before the
  restart and the first after it are not counted. Counts and distinct sets are restored exactly, so only miles are
  affected: when that span is 2 minutes or less, the day of the first answer counted after the restart gets
  `milesPartial = 1` and a note on Miles only ("Miles leave out a restart at 2:14 PM"), with no gap notice; it cannot
  set the most-miles record but can still set the busiest-day record. A longer span is a normal gap (above). The
  restart mark goes into the same copy as that first answer, so it is cleared only when that put succeeds; a refused
  or failed first put leaves it for the next answer. Restarts come from Worker deploys (which need Jeff's
  OK) and from Cloudflare moving or resetting the Durable Object; if miles notes from restarts turn out to be common,
  saving the last fixes is a separate decision.
- Distinct counts: each region (All NJ Transit, North Jersey, Bergen, your lines) keeps its own private set of
  vehicle IDs for the current hour and for the whole service day (in the checkpoint only, never in the endpoint), so
  the hourly and daily totals both count each bus once. About 3,000 IDs a day; the hour set clears when the hour
  bucket changes and the day set at 3 AM. Past hours keep only a number. No locations are stored by the stats code.
- Day rows: each finished service day becomes one row in SQLite
  `dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID`, kept forever. `body` is JSON:
  `{date, partial, milesPartial, regions: {nj, north, bergen, lines}}`, where each region is
  `{peak, peakAt, miles, distinct}` or null when that region has no polygons yet; `partial` is 1 when the day had a
  gap and `milesPartial` is 1 when a short restart broke the miles. Busiest day is the highest `regions.nj.distinct`
  over rows with `partial = 0`; most miles is the highest `regions.nj.miles` over rows with `partial = 0` and
  `milesPartial = 0`.
- Finished-day row: when a day ends, its totals (a few numbers, no IDs) become a pending row kept in memory and in
  the `stats-v1` checkpoint. Every save retries pending rows in one transaction (`ON CONFLICT DO NOTHING`, so a
  retry after a crash cannot double count) and drops them only after the insert commits. A refused or failed
  write at the rollover therefore loses nothing; the distinct-bus sets are not needed once the counts are taken.
  The rollover is part of the answer that crosses 3 AM, so the finished day's pending row is saved in the same put as
  that answer; if that put fails, neither happens and the next answer tries again. If the Worker restarts after 3 AM
  before any answer of the new day is counted, the loaded checkpoint still holds the old day, and the first answer
  counted rolls it over. The checkpoint keeps the time of the last answer before the restart, so the same whole-gap
  rule applies: the full stretch from that answer to the first answer after the restart is tested against 2 minutes
  before clipping (2:59:00 to 3:01:30 AM marks both days). The finished day joins
  any pending rows already in the checkpoint (one per day, never replacing another day's row). `ON CONFLICT DO
  NOTHING` keeps a retried insert from counting a day twice.

## Endpoint and privacy
New `GET /v1/stats`, same CORS and headers as `/v1/status`, cached about 60 seconds. It returns only totals and times:
no vehicle IDs, positions, trip IDs or rider data. That makes these counts readable by anyone who finds the URL, like
`/v1/transit-trouble` already is. They describe public buses, not riders. The alternative, an owner token in the
browser, would put a secret on the phone, so it is not used. Going live needs a Worker deploy, which waits for
Jeff's OK; until then the page says "Stats are not turned on yet".

Each part of the answer carries its own date or time: `sourceAt` (when the Worker received the last counted GPS
answer, not a per-bus reading time) for sections 1 to 4,
`yesterday.date` for section 5, `ghost.through` for section 6, and `records.since` plus `records.worstDelay.sourceAt`
for section 7. Requests with `Accept: application/json;profile=dale-train-stats` can also get optional `trains` windows
for the latest counted train service day and the seven service dates through that day, with coverage and aggregate counts by line.
When `sourceAt` is more than 5 minutes old the page shows a stale warning above the live sections; it measures how
old the last counted answer is.
The stats code writes no logs, so the checkpoint and its IDs never reach Worker logs.

## Checked before building
- Distance: reuses Dale's own `distanceM` (`src/domain/direction.ts`); no new code or package.
- Bus GPS parsing: reuses the `worker/busdv-archive.ts` helpers by export instead of copying them.
- Point in polygon: `@turf/boolean-point-in-polygon`
  (https://github.com/Turfjs/turf/tree/master/packages/turf-boolean-point-in-polygon; MIT, last push Dec 2, 2026)
  would add a dependency Jeff has not approved, so a short ray-casting check (under 50 lines) with the bounding-box
  prefilter does the job, with unit tests.
- County shapes: US Census 2024 cartographic boundary county file, 1:20,000,000
  (https://www2.census.gov/geo/tiger/GENZ2024/shp/cb_2024_us_county_20m.zip; public domain, 17 U.S.C. 105; primary
  government source; Jeff OK'd the download on Dec 8, 2026). Since Dec 31, 2026: `cb_2024_us_county_500k.zip`, same source.
- Storage: the existing BusFeed Durable Object, its SQLite storage and `reserveSpareWrites` budget; no new service.

## Not in this plan
The "Data and limits" mock-up (Cloudflare limits) is a separate decision for Jeff. Rail stats, maps and per-bus
detail are not included.

## Tests
Reducer: distinct counts per hour, peak, miles with jump and speed caps, service-day rollover at 3 AM including DST
days, region assignment with a fixture polygon, rail and 0,0 rows skipped. Endpoint: shape has no IDs or positions,
CORS like `/v1/status`, a refused reservation or failed put leaves the totals exactly as before that answer (counts,
miles, distinct sets, last fixes and "On the road now") and its time shows as a gap, an answer after a refused one is
counted normally, a database at or above `DATABASE_HEADROOM_BYTES` (or a size that is not a safe integer) refuses the
table create, day-row insert and `stats-v1` put and that answer becomes a gap, a restart loads exactly the counted totals (same totals as an uninterrupted run up to the last
counted answer), a restart of 2 minutes or less sets only `milesPartial` (no gap notice, busiest day still eligible),
a longer one is a gap, a refused or failed first put after a restart keeps the restart mark for the next answer, an
answer at or before the saved `sourceAt` changes nothing, a gap across 3 AM is split between the two days (2:59:00 to 3:01:30 AM marks both days partial), a
restart across 3 AM rolls the old day over on the first new answer and keeps it as one row beside an earlier pending
row, the pending row is saved in the same put as the answer that crossed 3 AM, a retried insert does not double
count, a bus seen in two hours counts once for the day. UI: e2e on Pixel 7 in English and Spanish, "not turned on"
and "not available yet" states, enlarged text, keyboard.
