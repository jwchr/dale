# Plan: "How sure are we?" uses same-hour buses when one trip is too new

Owner decision: Jeff, Dec 5, 2026, on pooling same-hour trips: "Yeah, the same hour... It's a good idea."

## Problem
"How sure are we?" counts only one scheduled trip at one stop on one day type. A Saturday-only trip gets one
measured day a week, so after weeks of recording it can still say "3 of 5 days measured". Riders read that as
"no history".

## Rule
1. Exact trip first. If the exact cell (route, direction, stop, scheduled minute, day type) has at least
   `MIN_CONFIDENCE_SAMPLES` measured days, answer exactly as today (`scope: 'trip'`).
2. Otherwise pool the cells in the same stored row (same route, direction, day type and clock hour of the
   scheduled time) at the same stop that are each BELOW the minimum. Trips that already have their own answer
   stay out of the pool, so subtracting their exact answers from a pooled answer can never isolate one short
   trip: every short trip at that stop and hour gets the same pooled answer, and that pool as a whole meets the
   minimum. Delays are already relative to each trip's own schedule, so buckets add.
   The minimum stays five distinct service days: count the union of the cells' date bitmaps, not arrivals
   (five trips on one Saturday is still one day). Every cell's bitmap uses the same `DATE_EPOCH` (bit i is
   that date plus i days, `src/domain/arrivalConfidence.ts`), so OR-ing them is the true union. If the pool reaches five days, answer with `scope: 'hour'`,
   `samples` = pooled arrivals, `days` = distinct service days, and `hour`. No trip count: a cell is a
   scheduled minute, not a trip identity, so the row cannot say how many trips it holds.
   A pooled answer carries totals only (buckets, counts, first and last date): no worst, best or earliest
   record, since those would expose single arrivals from trips that were each below the minimum.
   Over time, comparing answers before and after a fold shows what that fold added; that is already true of
   today's exact answers (the five-day minimum is the evidence rule in `docs/ARRIVAL_CONFIDENCE.md`, and these
   are counts about public buses, with no vehicle, rider or trip IDs), so this plan only guarantees that no
   single snapshot of answers reveals a cell below the minimum.
3. If the pool is also short, answer `insufficient` as today, with the exact trip's count (unchanged text).
4. Never pool across routes, directions, stops or day types. "Buses today" is not used: one day is one or two
   buses that share that day's traffic, which says little about a pattern.

`hour` is `Math.floor(schedMinute / 60)`, the row's GTFS service-day hour: 0 to 47, where 24 and up are after
midnight on the same service day (a 12:30 AM bus on Saturday night's service is hour 24 and is pooled only with
that service day's buses, never with Sunday's hour 0).

## Wording (EN and ES, only when `scope === 'hour'`)
- One extra line under the lead: "Based on 14 Saturday buses scheduled at this stop between 2 and 3 PM." /
  "Según 14 autobuses de sábado programados en esta parada entre las 2 y las 3 PM." (14 = arrivals; the hour is
  the scheduled hour, since a 2:55 bus may arrive after 3.)
- The hour range uses `hour % 24` and `(hour + 1) % 24`, each with its own AM or PM, and drops the first one
  when both match. Spanish uses "la 1" for one o'clock:
  - 0 or 24: "12 and 1 AM" / "las 12 y la 1 AM"; 1: "1 and 2 AM" / "la 1 y las 2 AM"
  - 11: "11 AM and 12 PM" / "las 11 AM y las 12 PM"; 12: "12 and 1 PM" / "las 12 y la 1 PM"
  - 13: "1 and 2 PM" / "la 1 y las 2 PM"; 23: "11 PM and 12 AM" / "las 11 PM y las 12 AM"
  - Hours 24 and up are the same service day's buses after midnight, on the next calendar day, so the range adds
    "(after midnight)" / "(después de la medianoche)": 24: "12 and 1 AM (after midnight)" /
    "las 12 y la 1 AM (después de la medianoche)"; 25: "1 and 2 AM (after midnight)" /
    "la 1 y las 2 AM (después de la medianoche)". Without it, "Saturday buses ... between 12 and 1 AM" would
    read as early Saturday morning.
  So the Spanish line is "...en esta parada entre {range}." with the articles inside the range.
- The share line counts buses, not days: "62% of 14 Saturday buses." / "62% de 14 autobuses de sábado."
- Pooled times are projections for this bus, not observed arrivals: the bar column header says "Expected
  arrival" / "Llegada esperada" instead of "Actual arrival"; the times are this bus's schedule plus the
  pooled delays.
- No record book in the pooled view (the answer has no records, and `parseConfidenceAnswer` rejects an
  `hour` answer that has any).
- The lead ("Most often 2:03 to 2:07") and the "Saturdays measured Nov 1 to Dec 5" line stay as they are: the
  times are this bus's schedule plus the pooled delays, and the dates are the pool's first and last day.
- `days` is not shown; it is used for the minimum and checked by the parser (from five up to `samples`).
- The exact-trip view (`scope: 'trip'`) is unchanged.

## Where
- `src/domain/arrivalConfidence.ts`: a pure `poolCells(cells, stopId)` (only cells below the minimum; sums buckets, unions date bitmaps,
  takes the earliest first date and latest last date, drops records, and gives the same result in any cell order) and `summarize` taking the row.
  `parseConfidenceAnswer` accepts the new fields and checks them; an answer without `scope` is `trip`.
- `worker/arrival-confidence.ts` `answer()`: the same single-row read it does now; no new reads or writes.
  Responses keep `public, max-age=600`; the cache key is the full URL, so a `pool=hour` answer and an exact
  answer never share a cache entry. It pools only when the request carries `pool=hour`; without it, it answers the exact trip as today, so a tab
  still running the old app never gets pooled numbers under exact-trip words.
- Query: `parseConfidenceQuery` accepts the five keys as today, or six with exactly `pool=hour`.
- Client: always sends `pool=hour` for an ordinary date, from "How sure are we?" and from the bus page's history
  (since Dec 31, 2026; until then a build flag, `VITE_HOUR_POOL`, kept it off while the live Worker rejected the extra
  key). The Dashboard's usual range stays on the bus's own trips.

## Tests
- Unit: exact cell at minimum wins; short exact + pool with five distinct days gives `hour` with correct
  counts and days, and no records; a ready sibling trip is never in the pool, and with one ready trip and one
  short trip at the stop the short trip stays `insufficient` (pooled answer minus exact answer cannot isolate it); five trips on one day stays `insufficient`; other stops,
  directions and day types are never pooled; no `pool=hour` gives the exact answer; old answer without `scope`
  parses as `trip`; bad `scope`, `days` or `hour` is rejected, and a pooled answer that carries
  records is rejected; bitmaps that partly overlap count once (3 days + 3 days
  with 2 shared is 4 days, so `insufficient`); the hour range for hours 0, 1, 11, 12, 13, 23 and 24 in EN and ES.
- Worker: answer() pools from the one row read only with the flag; no write happens on a read.
- e2e: the pooled lines show in EN and ES at 390 px with mocked answers; the exact-trip view is unchanged.

## Release order
1. Merge (client flag off: the live app behaves exactly as today).
2. After the running backfill finishes and with Jeff's OK: deploy the Worker (accepts `pool=hour`).
3. Done Dec 31, 2026: the flag is gone and the site always asks; check live at 390 px. Measured that day on 330
   scheduled trips at stops, on the live Worker: 5 more answers on three January days, mostly Saturdays on 163 to 166;
   other lines gain from about mid-January, when their weekend buses have five days saved.
Risky in Dale (Worker change): reviewed by CodeRabbit plus Neon.
