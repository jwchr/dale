# Plan: catch feeds that send wrong data (#343)

Asked by the Control Center for Jeff (Nov 30, 2026). Results go into the status the 30-minute data check
already reads (`/v1/collection`), so it can alert Jeff's phone. No new screen, no new request to NJ Transit,
no change to what is saved in the archive.

## What gets added

One new object, `collection.dataChecks`, next to `busDvCoverage`. Totals and flags only: no vehicle IDs,
no positions, no trip IDs (AGENTS.md: anything public shows totals only).

```
dataChecks: {
  at, flags: ["busdv-repeats", ...],          // empty list = nothing wrong found
  busDvRepeats:  { BUS: { rows, vehicles }, ... },
  busDvVsGtfsRt: { busDv, gtfsRt, gapPercent, minutesApart } | null,
  riverLine:     { cars, trips, lowSince } | null,
  feeds:         { "<feed>": "ok" | "empty" | "unreadable" | "unchanged" | "no-answer" }
}
```

## The five checks

- (a) Repeats. Each BUSDV2 getVehicleLocations answer already counts `rows` and unique `vehicles`
  (`busDvCoverage`). Flag `busdv-repeats` when rows > vehicles in the newest answer of any mode.
- (b) Light rail answers that are just the BUS list: already live from #341 as `lightRail`. This check
  copies `same-as-bus` into the flag list as `lightrail-same-as-bus:<mode>`; no new logic.
- (c) Two bus feeds disagree. Compare unique BUSDV2 BUS vehicles with the entity count of the bus
  GTFS-RT getVehiclePositions answer whose save time is closest, only if the two are under 2 minutes apart.
  Flag `bus-feeds-disagree` when the gap is over 20% of the larger count. Today it runs 8 to 13%.
- (d) River Line too few cars. Count River Line cars in the BUSDV2 answers (the `railVehicles` count
  already kept) and River Line trips in the same poll's rail GTFS-RT getTripUpdates answer (route 16,
  decoded with the gtfs-realtime-bindings the Worker already uses). "During service hours" means the
  trip count is above 0. Flag `river-line-low` once cars stay under half of trips for 30 minutes.
  Checked Dec 1 (Control Center, 24 hourly saved rail getTripUpdates files, 7 PM Nov 29 to 6 PM Nov 30 ET):
  River Line (route 16) appears in none of them, so NJ Transit's live trip list cannot be the yardstick.
  The other way is the issue's own: the archived static rail schedule, which the Worker does not carry today
  (a weekly script saves it to R2). That would mean a small River Line trips-per-half-hour table built from
  the schedule at rollover and shipped with the Worker. **Jeff chose this way** (Dec 1, 2026, via the Control
  Center: "Yes to all", approving the schedule-based table): build the table from NJ Transit's public rail
  schedule. "Trips" means only trips the schedule has running at the poll time, in Eastern service time,
  including trips that run past midnight. Flag `river-line-low` when live cars stay under half of scheduled
  trips for 30 minutes; no flag when the table has 0 trips for that half hour.
- (e) Feed health, with a rule per feed (reviews Dec 1: zero alerts or an unchanged forecast is healthy).
  Every feed in `rawArchive.records` gets an entry in one table in code, and a test fails if a feed has none.
  `no-answer` (no success for 3 poll gaps) and `unreadable` apply to all feeds. `unreadable` counts both the save
  step's `invalid-response` events and answers that were saved but could not be decoded (`records: null`, as
  `decodeFeed` and the statewide rail path record malformed answers), so a feed that answers with bad data is caught.
  A successful answer with a 0-byte body is its own state, `empty-body`, never `unreadable`: NJ Transit's rail
  `getAlerts` answered 0 bytes on every poll from 08:08Z Dec 1 (Control Center and builder checked saved files:
  SHA-256 of zero bytes) while rail positions and trip updates stayed readable. The status counts it as
  `{records: null, emptyBody: true}`; for alerts feeds it raises no flag, for vehicle and trip feeds it counts like `empty`.
  An answer left uncounted only because it is over the size limit (`tooLarge: true` from `countJson`) is not
  unreadable and never counts toward this flag. `empty` (0 records) applies only where zero is never normal: bus and rail vehicle
  positions and trip updates, and BUSDV2 boards and locations during service. `unchanged` applies only to
  vehicle position and trip update feeds: the digest covers the vehicle or trip entries only, never the
  header or its timestamp, so a frozen feed with a fresh header time is still caught. NWS alerts and
  forecast, 511NJ, Port Authority alerts and incidents, and NJ Transit RSS get only `no-answer` and
  `unreadable`. The digest (a short hash, never the bytes) and the time it last changed are kept in the
  Worker's existing saved state, so a restart or deploy does not restart the clock.

Hold times before a flag is raised, so one odd poll never wakes Jeff's phone: (a) and (b) three polls in a
row; (c) three paired comparisons in a row; (d) 30 minutes; (e) `no-answer` 3 poll gaps, `unreadable` and
`empty` three polls in a row, `unchanged` when the entries digest has not changed for 3 poll gaps. A flag clears after one
clean poll.

## Limits and risks

- Reads only what the Worker already fetched; adds no NJ Transit request and no storage write beyond
  a few numbers in the existing state. Recording keeps going if any check throws (each check is wrapped).
- A false alarm wakes Jeff's phone, so each flag needs its threshold held for the stated time, and the
  status names the numbers behind it.
- Risky in Dale (Worker, history collection): Codex review, then deploy with the usual
  preserve-enabled run and a live `/v1/collection` check.

## Tests

Unit tests with made-up answers for each flag: on and off at each threshold, the 2-minute pairing
window, the 30-minute River Line hold, the River Line table across midnight and a half hour with 0 scheduled trips, a feed that stops changing while its header time moves, a
healthy empty alerts feed and unchanged forecast raising nothing, the unchanged clock surviving a restart,
the hold time at each boundary, a feed missing from the rule table, a malformed answer that is saved with `records: null` raising `unreadable`, a large valid answer left uncounted (`tooLarge`) raising nothing, and a check that throws without
stopping the save. One test that `/v1/collection` holds no vehicle ID.
