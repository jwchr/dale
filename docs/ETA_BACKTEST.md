# True ETA research: backtest plan (#102)

Owner go-ahead: Jeff, builder chat, 2026-11-17 ("Do number 2, number 3, number 5. Number 7."; number 3 was #102). Research only: nothing here changes what riders see.

## Goal

Before Dale shows any "smarter" arrival estimate, prove on held-out days that it beats the simple baselines. If it does not, riders keep the schedule and live NJ Transit data they see today.

## Step 1: tool (this change)

`src/domain/etaBacktest.ts`, pure and unit tested on synthetic data only:

- `observedArrivals(samples)`: observed stop arrivals come only from official samples whose explicit stop call says the bus is stopped at that stop. The first such sample is the arrival. The latest earlier sample of the same trip, not at that stop, bounds it from below (`notBefore`), so sampling uncertainty stays visible. A plain position never becomes an arrival.
- `backtest(samples)` scores three baselines on delay samples grouped by a caller-chosen key (for example route, stop, weekday or weekend, and hour):
  - `schedule`: predicts zero delay.
  - `rolling28`: median delay over the previous 28 days for the same key.
  - `allHistory`: median delay over all earlier days for the same key.
- **No leakage:** a prediction uses only service days strictly before the day it predicts.
- **Abstain:** history baselines abstain with fewer than 5 earlier service days.
- **Metrics:** count predicted and abstained, mean / median / 90th-percentile absolute error in seconds, and how often the observed delay fell inside the 10th-90th percentile range (target about 80%).

## Step 1b: arrivals from GPS passes (plan, Dec 23, 2026)

Why: NJ Transit's bus feed never sends `stopped_at` (0 of 42,006 saved rows checked Dec 23, 2026), so `observedArrivals` finds nothing on real buses and the tool has never scored a real day.

- Arrivals come from `gpsPasses` in `src/domain/gpsArrivals.ts`, the rule arrival confidence (#383) and Transit Trouble (#519) already use: a GPS fix at the stop counts at that fix's time; a stop between two fixes at most 3 minutes apart counts at a time interpolated by distance. The first stop never counts, and the last stop counts only from a fix at it.
- Only bracketed passes are scored (`notBefore` set, or a fix at the stop). The bracket width is the timing uncertainty; the report gives its median and 90th percentile so an error smaller than the bracket is never claimed.
- A new pure function turns one service day's fixes plus its schedule into `DelaySample`s (observed pass time minus NJ Transit's scheduled time; Dale-estimated stop times are skipped and counted). `observedArrivals` stays for feeds that do send stop calls.
- Two keys are scored: the arrival confidence cell (route, direction, stop, scheduled time of day, day type), which is what riders see as "usually arrives", and a coarser one (route, stop, day type, hour).
- Unit tests use synthetic fixes only, and each new rule is shown to fail on a planted wrong result.

## Step 2: run on the private history (separate, risky change)

Changed Dec 23, 2026 (replaces the manual GitHub Action first planned): the run happens on the owner's Mac through a local read-only reader of `dale-history` (list and get only, no write binding, never deployed). Reason: an Action would need a new R2 read credential in repository secrets, and the saved history is small enough to read locally.

- Input: each saved day's `v1/<UTC date>/batches/` objects (2,811 objects, 29.4 MB compressed on Dec 18, 2026) and that day's schedule from `v1/schedules/`. Each object is checked against its manifest's size and SHA256; a failed or missing object is skipped and counted, never guessed.
- Cost: about 5,700 Class B reads per saved day (object plus manifest), so about 230,000 for 40 days. R2 includes 10,000,000 Class B a month; the Worker had 2,837,857 reserved over the last 32 days (`/v1/collection`, Dec 23, 2026). No paid usage is expected; the run stops if the total would pass 500,000 reads.
- Output: aggregate scores only (per route, per key type, and overall), written to a local file outside the repository. No samples, trip IDs, vehicle IDs or positions are printed, committed or published.
- The run is read-only: nothing in `dale-history`, the Worker or the app changes. A result changes what riders see only through a later, separately approved change.
- Reading the private archive is a data-pipeline change: this plan and the code that reads it get outside review (CodeRabbit plus Neon) before the run.
- Scheduled times come from the same schedule version (`feedVersion` and context) the samples were recorded under.

## Step 3: richer models, only if earned

Weather (NOAA/NWS, no key), incidents (511NJ) and peer buses come later. Each must beat `rolling28` on the same held-out days, segment by segment, before it is considered. No paid API and no new service.

## Honest limits

- The archive started in November 2026. Seasonal and year-to-year comparisons need more than one year.
- GPS passes are Dale's estimates, about 30 seconds apart at best. A stop with no bracketing fixes cannot be scored and is counted as missing, never guessed.
- Buses that never report GPS are not in the sample at all, so the scores describe buses that reported, not every scheduled bus.
