# Plan: Stats page with real numbers

Owner decision: Jeff, Dec 7, 2026, after seeing the Stats mock-up: "just get the version with the usable stats on my
phone or online or wahtever", then picked "Real Stats page" and said "GET going sir" (D100).

## What the rider sees
A "See stats" button beside "See recorded data" in Settings → Data source opens the Stats section, laid out like the
approved mock-up (`StatsMock.tsx`, not merged). Every number shows its source and age; a number Dale does not have
says "Not available yet", never a guess. English and Spanish, 12-hour times, Eastern time.

1. **On the road now**: buses reporting GPS in the last poll, for All NJ Transit, North Jersey, Bergen County and
   your lines (163, 164, 165, 166).
2. **Today by hour** (5 AM to now): distinct buses seen each clock hour, with a region switch and the busiest hour.
3. **Miles today**: GPS miles driven by reporting buses, for All NJ Transit and North Jersey, with the mock's fun
   comparisons and the note "Estimate from GPS readings about 30 seconds apart".
4. **Today so far**: most buses reporting at once (with time), first and last bus seen on your lines.
5. **Your lines yesterday**: per route, bus runs checked, 5+ and 10+ minutes late, worst delay, rush vs other share.
   Transit Trouble adds route 166 with #428 (method 2, Dec 2026); any route with no measured day says "Not available yet".
   Transit Trouble's day coverage comes along: a `partial` day shows "Partial day: some GPS readings missing" under the
   section, a `missing` day shows "Not available yet" for every route.
6. **Ghost buses**: the last finished day's "No GPS detected" count (labeled with its date) and 7-day scheduled vs
   ran, from the ghost rollups (#428). Rollups are written only for finished days, so there is no count for today.
7. **Records**: busiest day and most miles, counting since the first stats day; worst delay ever, labeled with the
   date Transit Trouble started counting (its own start, which can be earlier).

## Where the numbers come from
- Sections 1 to 4: the statewide NJ Transit `getVehicleLocations` (BUS) answer the Worker already polls about every
  30 seconds for history. A new pure reducer (`worker/stats-tally.ts`) reads each answer's VehicleID, VehicleLat,
  VehicleLong and VehicleRoute, the same fields `busDvCoverage` already counts. Rows with no fix, a 0,0 fix or a
  non-numeric route on a non-numeric vehicle (rail) are skipped, as there.
- Miles: distance between a vehicle's last two fixes, only when they are 10 seconds to 3 minutes apart and imply
  under 70 mph; anything else starts a new segment. Credited to the region of the newer fix.
- Regions: All NJ Transit is every reporting bus (some are in New York). North Jersey is Bergen, Essex, Hudson,
  Morris, Passaic, Sussex, Union and Warren counties. Counties come from US Census cartographic boundary polygons
  (public domain), simplified and committed as a small static file. Until that file is added (download needs Jeff's
  OK), county tiles say "Not available yet".
- Service day: 3 AM to 3 AM Eastern, so a 1 AM bus counts on the evening it belongs to. This applies only to the
  GPS counts (sections 1 to 4 and the busiest-day and most-miles records). Sections 5 and 6 keep the days their
  sources already use (Transit Trouble and the ghost rollup key each trip by its scheduled date, midnight to midnight
  Eastern) and always show that date ("Data for Dec 6, 2026"), so the two day rules are never mixed in one number.
  "Yesterday" there means the source day before the current 3 AM service day.
- Section 5: the existing Transit Trouble days (`dale_trouble_days`, rush groups) for yesterday, routes 163, 164,
  165, 165T and 166 (166 from #428 on). Transit Trouble counts each bus once per group (route, direction, day type) and
  per rush or other hours, so one bus that runs both ways, or in and out of rush hour, counts more than once. The page
  therefore says "Bus runs checked" with the note "A bus counts once for each direction, in rush hour and in other
  hours", never "buses", and adds the 5+ and 10+ minute counts the same way. A distinct-bus count per route would
  need Transit Trouble to keep a new private set and is not in this plan.
- Section 6: the newest ghost rollup in R2 (`rollups/v1/<date>.json`) from #428, which is always a finished day.
- Section 7: busiest day and most miles from the stats day rows below; worst delay from Transit Trouble running
  totals, shown with Transit Trouble's start date.

## Storage and limits
- In memory per poll; saved to Durable Object storage key `stats-v1` at most every 5 minutes (about 290 writes a
  day), only through `reserveSpareWrites`, so stats never take writes from raw history (D84). If refused, the next
  save carries the totals.
- Gaps are shown, not hidden: the Worker polls about every 30 seconds, so a gap is any stretch of more than 2 minutes
  (about four missed polls) with no counted answer. The same rule applies while running (two answers more than
  2 minutes apart), after a restart (the checkpoint's last answer time to the first new answer, which also covers a
  refused save), at the start of a day (3 AM to the first answer) and at its end (last answer to 3 AM). The day is
  then marked incomplete with the missing span, and the page says "Partial day: missing 3:10 to 3:45 PM" next to the
  hourly chart, miles and that day's records. Partial days never set the busiest-day or most-miles record. Replaying
  archived answers to fill gaps is not in this plan.
- Miles across a restart: the last fix of each bus is kept only in memory, never saved, so no locations are stored.
  After a restart each bus's first fix starts a new segment, and the distance it covered between its last fix before
  the restart and its first fix after is not counted. A restart under 2 minutes loses at most one reading per bus
  (miles are already labeled "about"); a longer one also marks the day partial, so that day cannot set a record.
- Distinct counts: the current hour and the whole service day each keep a private set of vehicle IDs (in storage
  only, never in the endpoint), so the hourly and daily totals both count each bus once. About 3,000 IDs a day;
  both sets are cleared when the hour or day ends. Past hours keep only a number. Each finished service day becomes one small row (date, peak, peak time, miles, distinct buses per region)
  in SQLite `dale_stats_days`, kept forever. No locations are stored by the stats code.
- Finished-day row: when a day ends, its totals (a few numbers, no IDs) become a pending row kept in memory and in
  the `stats-v1` checkpoint. Every save retries pending rows in one transaction (`ON CONFLICT DO NOTHING`, so a
  replay after a crash cannot double count) and drops them only after the insert commits. A refused or failed
  write at the rollover therefore loses nothing; the distinct-bus sets are not needed once the counts are taken.

## Endpoint and privacy
New `GET /v1/stats`, same CORS and headers as `/v1/status`, cached about 60 seconds. It returns only totals and times:
no vehicle IDs, positions, trip IDs or rider data. That makes these counts readable by anyone who finds the URL, like
`/v1/transit-trouble` already is. They describe public buses, not riders. The alternative, an owner token in the
browser, would put a secret on the phone, so it is not used. Going live needs a Worker deploy, which waits for
Jeff's OK; until then the page says "Stats are not turned on yet".

## Not in this plan
The "Data and limits" mock-up (Cloudflare limits) is a separate decision for Jeff. Rail stats, maps and per-bus
detail are not included.

## Tests
Reducer: distinct counts per hour, peak, miles with jump and speed caps, service-day rollover at 3 AM including DST
days, region assignment with a fixture polygon, rail and 0,0 rows skipped. Endpoint: shape has no IDs or positions,
CORS like `/v1/status`, write refusal keeps totals, repeated refusals then a restart mark the day incomplete with
the right span, a bus seen in two hours counts once for the day. UI: e2e on Pixel 7 in English and Spanish, "not turned on" and
"not available yet" states, enlarged text, keyboard.
