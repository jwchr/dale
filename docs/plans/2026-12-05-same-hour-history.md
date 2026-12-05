# Plan: "How sure are we?" uses same-hour buses when one trip is too new

Owner decision: Jeff, Dec 5, 2026, on pooling same-hour trips: "Yeah, the same hour... It's a good idea."

## Problem
"How sure are we?" counts only one scheduled trip at one stop on one day type. A Saturday-only trip gets one
measured day a week, so after weeks of recording it can still say "3 of 5 days measured". Riders read that as
"no history".

## Rule
1. Exact trip first. If the exact cell (route, direction, stop, scheduled minute, day type) has at least
   `MIN_CONFIDENCE_SAMPLES` measured days, answer exactly as today (`scope: 'trip'`).
2. Otherwise pool every cell in the same stored row (same route, direction, day type and clock hour of the
   scheduled time) at the same stop. Delays are already relative to each trip's own schedule, so buckets add.
   If the pool reaches the minimum, answer with `scope: 'hour'`, `trips` = number of pooled scheduled trips,
   and the hour shown as a 12-hour range (for example "between 2 and 3 PM").
3. If the pool is also short, answer `insufficient` as today, with the exact trip's count (unchanged text).
4. Never pool across routes, directions, stops or day types. "Buses today" is not used: one day is one or two
   buses that share that day's traffic, which says little about a pattern.

## Where
- `src/domain/arrivalConfidence.ts`: a pure `poolCells(cells, stopId)` and `summarize` taking an optional pooled
  cell plus `scope`/`trips`. Records (worst, best, earliest) keep their existing tie rules across cells.
  `parseConfidenceAnswer` accepts the new fields; an answer without `scope` is `trip` (old Worker still works).
- `worker/arrival-confidence.ts` `answer()`: the same single-row read it does now; no new reads or writes.
- `src/ui/HowSure.tsx` + `howSureStrings.ts`: when `scope === 'hour'`, one extra line under the lead, EN and ES:
  "Based on 14 Saturday buses at this stop between 2 and 3 PM." / "Según 14 autobuses de sábado en esta parada
  entre las 2 y las 3 PM." No new screen, setting or control.

## Tests
- Unit: exact cell at minimum wins; short exact + full pool gives `hour` with correct counts and records;
  other stops, directions and day types in the row are never pooled; short pool stays `insufficient` with the
  exact count; old answer without `scope` parses as `trip`; an hour past midnight (minute 1440+) labels correctly.
- Worker: answer() pools from the one row read; no write happens on a read.
- e2e: the pooled line shows in EN and ES at 390 px with mocked answers; the exact-trip view is unchanged.

## Release
Client part is backward compatible and can merge first. The Worker part needs a deploy, which waits for the
running backfill to finish and for Jeff's OK. Risky in Dale (Worker change): reviewed by CodeRabbit plus Neon.
