# True ETA research: backtest plan (#102)

Owner go-ahead: Jeff, builder chat, 2026-11-17 ("Do number 2, number 3, number 5. Number 7."; number 3 was #102). Research only: nothing here changes what riders see.

## Goal

Before Dale shows any "smarter" arrival estimate, prove on held-out days that it beats the simple baselines. If it does not, riders keep the schedule and live NJ Transit data they see today.

## Step 1: tool

`src/domain/etaBacktest.ts`, pure and unit tested on synthetic data only:

- `observedArrivals(samples)`: observed stop arrivals come only from official samples whose explicit stop call says the bus is stopped at that stop. The first such sample is the arrival. The latest earlier sample of the same trip, not at that stop, bounds it from below (`notBefore`), so sampling uncertainty stays visible. A plain position never becomes an arrival.
- `backtest(samples)` scores three baselines on delay samples grouped by a caller-chosen key:
  - `schedule`: predicts zero delay.
  - `recent20`: median delay over the key's latest 20 earlier service days: the last 20 distinct service dates, strictly before the predicted day, on which that key has at least one counted pass (a day with no pass for the key does not use up a slot). Changed Dec 23, 2026 (replaces `rolling28`, the previous 28 calendar days). Planned: `etaBacktest.ts` on main still has the 28-day rule until the tool change that goes with this plan merges. Reason: both keys carry the day type, and 28 calendar days usually hold only 4 Saturdays or 4 Sundays (5 only when a holiday runs weekend service), so a 28-day window almost never reached the 5-day minimum on a weekend. Tests cover a holiday on Sunday service, several passes on one date counting as one day, and exactly the last 20 qualifying dates being used.
  - `allHistory`: median delay over all earlier days for the same key. This is the baseline closest to the app, whose "usually arrives" history has no time window.
- **No leakage:** a prediction uses only service days strictly before the day it predicts.
- **Abstain:** history baselines abstain with fewer than 5 earlier service days.
- **Metrics:** count predicted and abstained, and mean / median / 90th-percentile absolute error in seconds. These are point-estimate scores: each observed time is one instant inside a GPS window (Step 1b), so no accuracy finer than that window is claimed.
- **Coverage:** how often the observed delay fell inside the exact 10th to 90th percentile of the earlier delays, in seconds (target about 80%). This checks the baseline's own interval. It is not the whole-minute range the app shows (`usualRange` in `src/domain/onTime.ts`), which rounds outward to one-minute buckets and shows nothing when a rank lands in an overflow bucket. Scoring the shown range with the app's own code is a possible later step and is not part of this change.

## Step 1b: arrivals from GPS passes (plan, Dec 23, 2026)

Why: NJ Transit's bus feed never sends `stopped_at` (0 of 42,006 saved rows checked Dec 23, 2026), so `observedArrivals` finds nothing on real buses and the tool has never scored a real day.

- Arrivals come from `deriveArrivals` in `src/domain/arrivalConfidence.ts`, the same function that builds the app's "usually arrives" history. It uses `gpsPasses` (`src/domain/gpsArrivals.ts`), the rule Transit Trouble (#519) also uses: a GPS fix at the stop counts at that fix's time; a stop between two fixes at most 3 minutes apart counts at a time interpolated by distance. The first stop never counts, and the last stop counts only from a fix at it.
- The delay is the observed pass time minus NJ Transit's scheduled time from the schedule version the sample was recorded under. Scheduled instants use `tripTimeAt` (GTFS rule: noon minus 12 hours on the service date, so times past 24:00 and clock-change days are right). The target is the scheduled departure (`trip.times`, what `tripTimeAt` reads), the same time the app's "usually arrives" history is keyed on; GTFS stores arrivals separately (`trip.arrivals`, `scripts/gtfs-lib.mjs`), and on NJ Transit bus stops the two are nearly always equal. A pass is when the bus reaches the stop, so at a stop with dwell built in it is measured against a later time than it truly targets. The report gives how many scored passes are at stops whose scheduled arrival differs from the departure and the median of that difference, so any such bias is visible; if it is more than 1% of scored passes, those stops are scored against their scheduled arrival in a separate set. Dale-estimated stop times are skipped and counted. `observedArrivals` stays for feeds that do send stop calls.
- **Headline scores use bounded passes only.** A pass is bounded when an earlier fix of the same bus, at most 3 minutes before, gives a lower bound (`notBefore`). A fix at a stop with no such earlier fix has no bound (the bus may have arrived minutes before), so it appears only in a separate "all passes" set printed for comparison and is never used for a claim.
- **GPS fixes stay with their own bus.** Two buses can report the same trip when there is a swap or a bus still carries an old trip. Each bus's fixes are followed by short tag, so fixes from different buses cannot make up a pass. The delay-history scores keep the first pass at each stop. NJ Transit estimate scores use the bus selection rule in Step 2b.
- **At-stop passes.** An at-stop pass is a fix within 80 metres of the stop (`AT_STOP_M`, `src/domain/tripProgress.ts`). The bus may still have been short of the stop at that fix, so its true time can be somewhat later than the fix; the plan has no honest bound for how much. The report therefore gives every score separately for at-stop and between-fixes passes as well as together, so a gap between the two shows.
- **Window.** The window is the observed time minus that lower bound. The report gives the share of passes with a window, its median and its 90th percentile. For a stop between two fixes the true pass can also be later than the interpolated time, up to the later fix (at most 3 minutes after the earlier one). The tool change exposes that later fix time as one optional field on a GPS pass (`notAfter` in `src/domain/gpsArrivals.ts`, carried into the arrival event as `lateSeconds`), so each between-fixes pass has both ends, earlier fix to later fix. An at-stop pass has only its lower end: its true time can be after the fix, with no known limit. The report also gives the median and 90th percentile of that full width for between-fixes passes, and a third set of scores ("tight") for between-fixes passes whose full width, both sides together, is 60 seconds or less, measured on the raw fix times in milliseconds (later bound minus earlier bound, at most 60,000 ms), never on rounded seconds, so a 60.9-second bracket is not tight. A pass 18 seconds after one fix and 162 seconds before the next is therefore not tight.
- **Same targets.** `schedule` predicts every pass, while the two history baselines abstain on a key's first five service days. Baselines are compared only on the passes all of them predicted; each baseline's own predicted and abstained counts are still reported separately.
- **When one baseline beats another.** This comparison uses between-fixes passes only, since only they have both ends; at-stop passes keep their own point scores and are never used for it. For each such pass the true time lies somewhere between its two ends, so each baseline's absolute error has a smallest and a largest possible value. The report gives the median of each (best case and worst case) on the shared passes. One baseline is called better only when its worst-case median is below the other's best-case median; anything else is reported as no clear difference. The plain median stays in the report as a point estimate. These bounds take the fix times and positions as reported; GPS position error near a stop is not bounded.
- Two keys are scored. The cell (route, direction, stop, scheduled minute, day type) is the app's own key for "usually arrives"; a schedule change that moves a trip by a minute starts a new cell here exactly as it does in the app, and those cold starts show up in the abstained count. The coarser key is (route, direction, stop, day type, service-day hour), where the hour is the scheduled GTFS hour, 0 to 47, never the wall-clock hour.
- Day type (weekday, Saturday, Sunday) comes from the trip's GTFS calendar through `dayTypeOf`, so a holiday running Sunday service is a Sunday.
- Unit tests use synthetic fixes only, and each new rule is shown to fail on a planted wrong result.

## Step 2: run on the private history (separate, risky change)

Changed Dec 23, 2026 (replaces the manual GitHub Action first planned): the run happens on the owner's Mac through a local read-only reader of `dale-history`. Reason: an Action would need a new R2 read credential in repository secrets, and the saved history is small enough to read locally.

- **Reader.** About 17 lines run with `wrangler dev` on localhost under the owner's existing Cloudflare login: it answers `GET /list?prefix=` (one page of at most 1,000 keys, with a cursor for the next page) and `GET /get?key=` and nothing else, makes exactly one storage call per request, and refuses any prefix or key that does not start with `v1/`, so it cannot list the whole bucket or reach the raw originals. It listens on 127.0.0.1 only and needs a random token: the runner makes a new 32-byte token for each run, starts the reader with it, and sends it in one request header; a request without the exact token gets 403 and no storage call. So another program or web page on the Mac cannot use it. It is read-only by its code, not by its credential (an R2 binding cannot be made read-only), so it has no put or delete call, is never deployed, and is kept out of the repository so no workflow can publish it. Its source goes to the reviewers with the runner. A read-only R2 token would enforce this better but needs a new credential, which is the owner's call and is not asked for here.
- **Input.** The archive is filed by UTC date (`v1/<UTC date>/batches/`, 2,811 objects and 29.4 MB compressed on Dec 18, 2026), and 7 PM Eastern is UTC midnight in winter, so one service day spans two UTC folders. The run reads the folders in date order and each folder's saves in save order as one continuous stream, carrying every bus's last fix across the folder boundary the way the Worker's arrival fold does. Samples are grouped by the GTFS service date in each trip's ID (America/New_York), never by folder, and the no-leakage rule uses that service date. `--from` and `--to` name UTC folders, not service dates. A save is always filed under the UTC date of its poll attempt (`worker/history-archive.ts`, the batch key), so a save that finishes after midnight stays in its attempt's folder, and the run reads folders in date order and saves in attempt order. A service date is scored as a predicted day only when its whole span, from its first to its last scheduled stop time that day (GTFS hours run to 47, and clock-change days are 23 or 25 hours), plus 3 hours after its last scheduled stop time for late buses, lies inside the folders read (a pass more than 3 hours late is outside every score). Edge service dates that fail this still count as history for later days, but are never scored; the report names the first and last scored service dates and counts the passes left out this way. Tests cover an overnight trip, a clock-change day and a schedule change at a folder boundary.
- **Integrity.** Every batch and every schedule is checked against its manifest: compressed size and SHA256, raw size and SHA256, and the raw SHA256 in the object's key. Each batch is scored against the schedule its own manifest names, and only when the batch's own `contextKey` (feed version plus schedule SHA256) leads to exactly the schedule key that manifest points to; a disagreement skips the batch. Two batches can share one save time, so a save time with two different objects is skipped and counted, never merged, even when the two sit on different list pages (the whole folder is listed before any batch is read). Tests cover both failures. A batch that is missing, fails a check, cannot be decoded, or whose schedule is missing or fails a check is skipped and counted by reason, never guessed. A poll that was never saved leaves no object, so listing cannot see it; that day simply has fewer samples.
- **Cost.** About 5,700 Class B reads per saved day (object plus manifest), so about 230,000 for 40 days, plus about 6 Class A list calls a day (1,000 keys a page; the runner asks for each page itself). R2 includes 10,000,000 Class B and 1,000,000 Class A a month; the Worker had 2,837,857 Class B reserved over the last 32 days (`/v1/collection`, Dec 23, 2026). No paid usage is expected. The runner counts every list page and every get against one cap of 500,000, one storage call each, never retries, and stops at the cap, keeping the scores from the batches already finished. The cap is for the whole month, not one run: every run adds its reads to a small local ledger file (month and count only), and a run's own cap is 500,000 minus what the ledger already shows for that month, so restarts cannot add up past it. Before reading, the runner also checks the account's room using the Worker's own Class B count in `/v1/collection` (its last 32 days, which covers any billing month), and does not start unless that count plus this run's cap leaves at least 5,000,000 of the 10,000,000 free Class B reads. A run that stops early says so in the report (`stopped` and the last fully read folder), and the report file is written whole to a temporary name and renamed, so a crash never leaves half a report.
- **Output and logs.** One local file outside every worktree of the repository holds aggregate scores only (per route, per key type, per pass set, and overall) plus the counts that show selection: batches skipped by reason, passes skipped by reason, passes counted, and the window figures. Errors print a fixed message, never object contents. No samples, trip IDs, vehicle IDs or positions are printed, committed or published.
- The run is read-only: nothing in `dale-history`, the Worker or the app changes. A result changes what riders see only through a later, separately approved change.
- Reading the private archive is a data-pipeline change: this plan and the code that reads it get outside review (CodeRabbit plus Neon) before the run. The runner changes no file under `worker/` and nothing the Worker saves or serves. Two shared domain files (`src/domain/gpsArrivals.ts`, `src/domain/arrivalConfidence.ts`) gain one optional field each for the later bound; the Worker's own code reads passes and events field by field, so the new fields reach no storage and no response.

## Step 2b: NJ Transit's own estimates

When NJ Transit says a bus is 5, 10, 15, 20 or 30 minutes away, how far off is it?

1. For each trip, stop and lead time, keep the first estimate in the one-minute window ending at that lead time. A 5-minute estimate is more than 4 and at most 5 minutes away.
2. Use the arrival estimate when both are available, or the departure estimate when it is the only one. Count each kind.
3. Subtract the estimated time from the GPS pass time in seconds. Positive means the bus came later than predicted.
4. Use only estimates observed strictly before that bus's earlier GPS bound, or before its pass time if there is no earlier bound. A later bus can use estimates published after the first bus passed.
5. Count missing windows by reason. `passed-first` means the latest eligible estimate still said more than the requested minutes. `skipped-over` means estimates went below the window without landing in it. `none` means no eligible estimate was saved.
6. A cancellation clears a trip's saved estimates, and a skipped stop clears only that stop's, for each bus whose pass has yet to occur. Count and ignore malformed rows. Count batches with predictions left out for size. Those batches cannot tell us whether NJ Transit gave an estimate.
7. When a service date closes, score the bus that passes the most distinct stops. On a tie use the earliest first pass, then the short tags in a fixed order. An explicit stop call belongs to the bus that made it. Passes without a bus tag do not count as another bus. They supply stops without a selected pass, with first-report precedence when at most one tagged bus produces passes. A second bus that only reports briefly need not cost a whole trip. Exclude the trip if a second bus passes at least five distinct stops, since NJ Transit's estimates name the trip and either bus could be the one it describes.
8. Score only fully covered service dates, using the same rule as the rest of the backtest.
9. The headline set uses GPS passes with two bounding fixes. Report best- and worst-case median absolute errors as well as point scores. Show at-stop, explicit stop-call and all-pass scores separately.
10. Compare with the printed departure time on exactly the same passes. Call a winner only when its worst-case median is strictly below the other's best-case median.

The `njtEstimates` report gives aggregate counts, errors and shares overall and per route for each lead time, including how often a bus came more than a minute early. `multiVehicleTrips` gives the number of trips excluded by rule 7, the trips with at least one counted pass, and the share excluded, over the scored service dates only. Trips outside the corridor and dates only partly read are in neither number, so they cannot thin out the share. `multiVehicleTripsByServiceDay` gives those figures for each scored service date, and `njtEstimates.multiVehicleTripsExcluded` repeats the exclusions. `tripsWithMultipleVehicles` counts all trips with reports from multiple tagged buses, including trips that are scored. The run blocks a claim (`multi-vehicle`) when the share is above 5% on any scored service date. Keeping each bus's fixes apart leaves that limit to guard against the share of trips whose estimates are still ambiguous. GPS fixes are about 30 seconds apart at best, and buses without GPS are outside the sample.

### First result (run Dec 26, 2026, on saves from Dec 14 to 20, 2026)

Historical result under the old rule, which excludes every trip reported by multiple buses and blocks a claim above 1%. Six full service days (Dec 14 to 19), 38,843 reads, 790,272 GPS passes; no listed save was missing its object, unreadable or without its schedule (15,264 had no estimates in them, see below). Error is the real pass minus NJ Transit's estimate, so plus means the bus came later than it said.

| NJ Transit said | Scored | Usual error | Half were within | Within 1 min | Within 3 min | More than 1 min early | Printed schedule, half within |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 5 min | 8,248 | +52 s | 57 s | 52% | 93% | 3% | 314 s |
| 10 min | 8,074 | +89 s | 98 s | 31% | 79% | 7% | 293 s |
| 15 min | 8,092 | +115 s | 126 s | 25% | 66% | 9% | 269 s |
| 20 min | 8,065 | +128 s | 145 s | 21% | 59% | 10% | 247 s |
| 30 min | 7,973 | +138 s | 157 s | 22% | 55% | 9% | 206 s |

(Passes between two GPS fixes only. The best-case and worst-case medians differ by about 35 seconds.)

By route when it said 10 minutes, all passes, routes with 1,000 or more scored:

| Route | Scored | Usual error | Within 3 min |
| --- | --- | --- | --- |
| 166 | 4,296 | +130 s | 68% |
| 165 | 2,069 | +68 s | 87% |
| 190U | 2,050 | +111 s | 71% |
| 159 | 1,636 | +90 s | 79% |
| 163 | 1,601 | +83 s | 88% |
| 190 | 1,359 | +101 s | 71% |
| 161 | 1,329 | +90 s | 85% |

"All passes" also counts a fix at the stop, whose real time can be later by an unknown amount, so this table is looser than the first one and is for comparing routes only.

What this can and cannot say:

- **It leans toward quiet hours.** Until #550 (Dec 25, 2026) a save left out NJ Transit's estimates when they made it too big, and saves are biggest when the most buses run. 15,264 saves had none, so 94% of the passes had no estimate to score. Rush hours are mostly missing.
- **The old rule blocks this result.** 18.5% of the trips were reported by more than one bus and were left out. That exceeded the 1% limit used for this run (`multi-vehicle`).
- Six days are too few for the "usually" range: it needs five earlier days of the same kind for each stop and time, so its coverage was not scored. The January run below has it.
- Buses with no GPS are not in it.

### January result (run Jan 1, 2027, on saves from Dec 26 to 31, 2026)

The rules above as they stand (rule 7 and the 5% limit). Five full service days (Dec 26 to 30), 34,586 reads, 678,021 GPS passes; every listed save was read and none lacked its estimates. 358 of 11,956 trips (3.0%) were left out for two buses, 4.0% on the worst day, so nothing blocks the result. Passes between two GPS fixes:

| NJ Transit said | Scored | Usual error | Half were within | Within 1 min | Within 3 min | More than 1 min early | 9 in 10 within | Printed schedule, half within |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 5 min | 140,011 | +39 s | 51 s | 57% | 94% | 5% | 147 s | 201 s |
| 10 min | 128,072 | +58 s | 83 s | 38% | 82% | 12% | 237 s | 210 s |
| 15 min | 112,555 | +75 s | 109 s | 30% | 71% | 16% | 312 s | 220 s |
| 20 min | 97,545 | +90 s | 132 s | 25% | 63% | 17% | 377 s | 227 s |
| 30 min | 70,303 | +117 s | 169 s | 20% | 52% | 19% | 500 s | 239 s |

NJ Transit's estimate clearly beats the printed schedule at every lead time. By route when it said 10 minutes, the rider's lines and the busiest others:

| Route | Scored | Usual error | Within 3 min |
| --- | --- | --- | --- |
| 166 | 19,989 | +66 s | 80% |
| 165 | 13,328 | +60 s | 80% |
| 163 | 8,584 | +51 s | 86% |
| 164 | 5,378 | +63 s | 83% |
| 161 | 5,077 | +52 s | 83% |
| 168 | 4,528 | +69 s | 80% |
| 190 | 4,515 | +78 s | 78% |
| 165T | 1,739 | +52 s | 85% |

What it can and cannot say:

- **About 20 of those "late" seconds are Dale's.** The places in NJ Transit's feed are about 20 seconds older than their time stamps (`PLACE_AGE_MS`, #730), so a pass is read about 20 seconds late.
- It is a holiday week, with light traffic on some days. The nightly score will say whether ordinary weeks differ.
- Estimates that never landed in the one-minute window are not scored: at 10 minutes 53,128 passes skipped over it and 850 came before it.
- Buses with no GPS are not in it.

**The "usually" range.** A second run over every save from Nov 29 to Dec 31 (32 service days, 186,103 reads, 3,038,060 passes, no object skipped) scored Dale's own history. Three days had over 5% of their trips left out for two buses (Dec 5 with 6.0%, Dec 12 with 5.8%, Dec 24 with 6.3%), so it reads as blocked (`multi-vehicle`) for NJ Transit's estimates. That rule is about estimates that name a trip and not a bus; these numbers do not use them.

| Passes between two GPS fixes with five earlier days | Scored | Half within | Best to worst case | 9 in 10 within |
| --- | --- | --- | --- | --- |
| Printed schedule | 228,655 | 207 s | 188 to 226 s | not worked out for the same passes |
| The same trip and stop on the last 20 days | 228,655 | 161 s | 142 to 180 s | 667 s |

- The history clearly beats the schedule for the same trip and stop. Grouped by the hour instead, it is better (174 against 210 s) but not clearly.
- All of history and the last 20 days give the same answer, since there are only 32 days.
- **Its 10th to 90th percentile interval held 57% of the passes, not 80%** (62% over all passes with two bounds). Five to ten earlier days are too few to find the ends of a range, and the days scored run into Christmas week. It is the exact interval of step 1, not the wider whole-minute range the app shows, so the app's own range is still unmeasured. Do not promise "8 of 10" for either. Run it again with more weeks.

## Step 3: richer models, only if earned

Weather (NOAA/NWS, no key), incidents (511NJ) and peer buses come later. Each must beat `recent20` on the same held-out days, segment by segment, before it is considered. No paid API and no new service.

## Honest limits

- The archive started in November 2026. Seasonal and year-to-year comparisons need more than one year, and weekend keys have only a handful of days so far.
- GPS passes are Dale's estimates, about 30 seconds apart at best. A stop with no bounding fix is not in the headline scores.
- Only the lines Dale's arrival history covers are scored (`onCorridorLine`); other lines are skipped and counted.
- The first stop of a trip is never scored, and the last stop only when a fix lands at it, so terminals with weak GPS are under-sampled.
- Buses that never report GPS are not in the sample at all, so the scores describe buses that reported, not every scheduled bus.
