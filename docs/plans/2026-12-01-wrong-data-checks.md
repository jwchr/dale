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
  Change from the issue: the issue says the archived static rail schedule; the Worker does not carry
  that file (a weekly script saves it to R2), and NJ Transit's own live trip list is the same schedule
  as it runs today. Before building, the Control Center's R2 reader confirms that route 16 trips appear
  in saved rail getTripUpdates answers; if they do not, (d) waits and goes back to Jeff.
- (e) Feed health. For every raw feed in `rawArchive.records`, mark `empty` (0 records),
  `unreadable` (the save step already counts `invalid-response`), `unchanged` (same bytes digest for
  longer than 3 times that feed's normal poll gap), or `no-answer` (no success for 3 poll gaps).
  The digest is a short hash kept in Worker memory, never the bytes themselves.

## Limits and risks

- Reads only what the Worker already fetched; adds no NJ Transit request and no storage write beyond
  a few numbers in the existing state. Recording keeps going if any check throws (each check is wrapped).
- A false alarm wakes Jeff's phone, so each flag needs its threshold held for the stated time, and the
  status names the numbers behind it.
- Risky in Dale (Worker, history collection): Codex review, then deploy with the usual
  preserve-enabled run and a live `/v1/collection` check.

## Tests

Unit tests with made-up answers for each flag: on and off at each threshold, the 2-minute pairing
window, the 30-minute River Line hold, a feed that stops changing, and a check that throws without
stopping the save. One test that `/v1/collection` holds no vehicle ID.
