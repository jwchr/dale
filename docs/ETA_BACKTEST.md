# True ETA research: backtest plan (#102)

Owner go-ahead: Jeff, builder chat, 2026-11-17 ("Do number 2, number 3, number 5. Number 7."; number 3 was #102). Research only: nothing here changes what riders see.

## Goal

Before Dale shows any "smarter" arrival estimate, prove on held-out days that it beats the simple baselines. If it does not, riders keep the schedule and live NJ Transit data they see today.

## Step 1: tool

`src/domain/etaBacktest.ts`, pure and unit tested on synthetic data only:

- `observedArrivals(samples)`: observed stop arrivals come only from official samples whose explicit stop call says the bus is stopped at that stop. The first such sample is the arrival. The latest earlier sample of the same trip, not at that stop, bounds it from below (`notBefore`), so sampling uncertainty stays visible. A plain position never becomes an arrival.
- `backtest(samples)` scores three baselines on delay samples grouped by a caller-chosen key:
  - `schedule`: predicts zero delay.
  - `recent20`: median delay over the key's latest 20 earlier service days. Changed Dec 23, 2026 (replaces `rolling28`, the previous 28 calendar days). Planned: `etaBacktest.ts` on main still has the 28-day rule until the tool change that goes with this plan merges. Reason: both keys carry the day type, and 28 calendar days hold at most 4 Saturdays or 4 Sundays, so a 28-day window could never reach the 5-day minimum on a weekend.
  - `allHistory`: median delay over all earlier days for the same key. This is the baseline closest to the app, whose "usually arrives" history has no time window.
- **No leakage:** a prediction uses only service days strictly before the day it predicts.
- **Abstain:** history baselines abstain with fewer than 5 earlier service days.
- **Metrics:** count predicted and abstained, and mean / median / 90th-percentile absolute error in seconds. These are point-estimate scores: each observed time is one instant inside a GPS window (Step 1b), so no accuracy finer than that window is claimed.
- **Coverage:** how often the observed delay fell inside the exact 10th to 90th percentile of the earlier delays, in seconds (target about 80%). This checks the baseline's own interval. It is not the whole-minute range the app shows (`usualRange` in `src/domain/onTime.ts`), which rounds outward to one-minute buckets and shows nothing when a rank lands in an overflow bucket. Scoring the shown range with the app's own code is a possible later step and is not part of this change.

## Step 1b: arrivals from GPS passes (plan, Dec 23, 2026)

Why: NJ Transit's bus feed never sends `stopped_at` (0 of 42,006 saved rows checked Dec 23, 2026), so `observedArrivals` finds nothing on real buses and the tool has never scored a real day.

- Arrivals come from `deriveArrivals` in `src/domain/arrivalConfidence.ts`, the same function that builds the app's "usually arrives" history. It uses `gpsPasses` (`src/domain/gpsArrivals.ts`), the rule Transit Trouble (#519) also uses: a GPS fix at the stop counts at that fix's time; a stop between two fixes at most 3 minutes apart counts at a time interpolated by distance. The first stop never counts, and the last stop counts only from a fix at it.
- The delay is the observed pass time minus NJ Transit's scheduled time from the schedule version the sample was recorded under. Scheduled instants use `tripTimeAt` (GTFS rule: noon minus 12 hours on the service date, so times past 24:00 and clock-change days are right). Dale-estimated stop times are skipped and counted. `observedArrivals` stays for feeds that do send stop calls.
- **Headline scores use bounded passes only.** A pass is bounded when an earlier fix of the same bus, at most 3 minutes before, gives a lower bound (`notBefore`). A fix at a stop with no such earlier fix has no bound (the bus may have arrived minutes before), so it appears only in a separate "all passes" set printed for comparison and is never used for a claim.
- **Window.** The window is the observed time minus that lower bound. The report gives the share of passes with a window, its median and its 90th percentile. For a stop between two fixes the true pass can also be later than the interpolated time, up to the later fix (at most 3 minutes after the earlier one). The tool change exposes that later fix time as one optional field on a GPS pass (`notAfter` in `src/domain/gpsArrivals.ts`, carried into the arrival event as `lateSeconds`), so each bounded pass has both ends: earlier fix to later fix between two fixes, earlier fix to the fix itself at a stop. The report also gives the median and 90th percentile of that full width, and a third set of scores ("tight") for passes whose full width, both sides together, is 60 seconds or less (whole seconds, each side rounded). A pass 18 seconds after one fix and 162 seconds before the next is therefore not tight.
- **Same targets.** `schedule` predicts every pass, while the two history baselines abstain on a key's first five service days. Baselines are compared only on the passes all of them predicted; each baseline's own predicted and abstained counts are still reported separately.
- **When one baseline beats another.** For each bounded pass the true time lies somewhere between its two ends, so each baseline's absolute error has a smallest and a largest possible value. The report gives the median of each (best case and worst case) on the shared passes. One baseline is called better only when its worst-case median is below the other's best-case median; anything else is reported as no clear difference. The plain median stays in the report as a point estimate. These bounds take the fix times and positions as reported; GPS position error near a stop is not bounded.
- Two keys are scored. The cell (route, direction, stop, scheduled minute, day type) is the app's own key for "usually arrives"; a schedule change that moves a trip by a minute starts a new cell here exactly as it does in the app, and those cold starts show up in the abstained count. The coarser key is (route, direction, stop, day type, service-day hour), where the hour is the scheduled GTFS hour, 0 to 47, never the wall-clock hour.
- Day type (weekday, Saturday, Sunday) comes from the trip's GTFS calendar through `dayTypeOf`, so a holiday running Sunday service is a Sunday.
- Unit tests use synthetic fixes only, and each new rule is shown to fail on a planted wrong result.

## Step 2: run on the private history (separate, risky change)

Changed Dec 23, 2026 (replaces the manual GitHub Action first planned): the run happens on the owner's Mac through a local read-only reader of `dale-history`. Reason: an Action would need a new R2 read credential in repository secrets, and the saved history is small enough to read locally.

- **Reader.** About 17 lines run with `wrangler dev` on localhost under the owner's existing Cloudflare login: it answers `GET /list?prefix=` (one page of at most 1,000 keys, with a cursor for the next page) and `GET /get?key=` and nothing else, makes exactly one storage call per request, and refuses any prefix or key that does not start with `v1/`, so it cannot list the whole bucket or reach the raw originals. It is read-only by its code, not by its credential (an R2 binding cannot be made read-only), so it has no put or delete call, is never deployed, and is kept out of the repository so no workflow can publish it. Its source goes to the reviewers with the runner. A read-only R2 token would enforce this better but needs a new credential, which is the owner's call and is not asked for here.
- **Input.** The archive is filed by UTC date (`v1/<UTC date>/batches/`, 2,811 objects and 29.4 MB compressed on Dec 18, 2026), and 7 PM Eastern is UTC midnight in winter, so one service day spans two UTC folders. The run reads the folders in date order and each folder's saves in save order as one continuous stream, carrying every bus's last fix across the folder boundary the way the Worker's arrival fold does. Samples are grouped by the GTFS service date in each trip's ID (America/New_York), never by folder, and the no-leakage rule uses that service date. The first and last service day of a range are cut at a folder edge; their samples are kept, because each one is a whole observation keyed by its scheduled time.
- **Integrity.** Every batch and every schedule is checked against its manifest: compressed size and SHA256, raw size and SHA256, and the raw SHA256 in the object's key. Each batch is scored against the schedule its own manifest names. A batch that is missing, fails a check, cannot be decoded, or whose schedule is missing or fails a check is skipped and counted by reason, never guessed. A poll that was never saved leaves no object, so listing cannot see it; that day simply has fewer samples.
- **Cost.** About 5,700 Class B reads per saved day (object plus manifest), so about 230,000 for 40 days, plus about 6 Class A list calls a day (1,000 keys a page; the runner asks for each page itself). R2 includes 10,000,000 Class B and 1,000,000 Class A a month; the Worker had 2,837,857 Class B reserved over the last 32 days (`/v1/collection`, Dec 23, 2026). No paid usage is expected. The runner counts every list page and every get against one cap of 500,000, one storage call each, never retries, and stops at the cap, keeping the scores from the batches already finished.
- **Output and logs.** One local file outside every worktree of the repository holds aggregate scores only (per route, per key type, per pass set, and overall) plus the counts that show selection: batches skipped by reason, passes skipped by reason, passes counted, and the window figures. Errors print a fixed message, never object contents. No samples, trip IDs, vehicle IDs or positions are printed, committed or published.
- The run is read-only: nothing in `dale-history`, the Worker or the app changes. A result changes what riders see only through a later, separately approved change.
- Reading the private archive is a data-pipeline change: this plan and the code that reads it get outside review (CodeRabbit plus Neon) before the run. The runner changes no file under `worker/` and nothing the Worker saves or serves. Two shared domain files (`src/domain/gpsArrivals.ts`, `src/domain/arrivalConfidence.ts`) gain one optional field each for the later bound; the Worker's own code reads passes and events field by field, so the new fields reach no storage and no response.

## Step 3: richer models, only if earned

Weather (NOAA/NWS, no key), incidents (511NJ) and peer buses come later. Each must beat `recent20` on the same held-out days, segment by segment, before it is considered. No paid API and no new service.

## Honest limits

- The archive started in November 2026. Seasonal and year-to-year comparisons need more than one year, and weekend keys have only a handful of days so far.
- GPS passes are Dale's estimates, about 30 seconds apart at best. A stop with no bounding fix is not in the headline scores.
- Only the lines Dale's arrival history covers are scored (`onCorridorLine`); other lines are skipped and counted.
- The first stop of a trip is never scored, and the last stop only when a fix lands at it, so terminals with weak GPS are under-sampled.
- Buses that never report GPS are not in the sample at all, so the scores describe buses that reported, not every scheduled bus.
