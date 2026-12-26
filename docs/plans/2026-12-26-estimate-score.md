# How good NJ Transit's arrival times are, by route (E1, D102)

Owner request: D102, item 2 (Jeff, Dec 10, 2026) asks for a score of NJ Transit's arrival estimates by route on Stats, next to the count of scheduled trips that showed up. The count is live. This is the plan for the score. Risky (reads the private archive, writes to the live store): two outside reviews.

## What you will see
On Stats, one line per route, for example: **"When NJ Transit says 10 minutes: 79% came within 3 minutes. Usually 1 min later than it said."** with the number of arrivals checked and the days they cover. One line, not a new screen. It follows the days Stats is already showing: one day when a day is picked, otherwise the last 28 days, so each route has its daily score as E1 asks. A real screenshot goes to Jeff before it is live.

- "Usually" is the middle error, in whole minutes. Under 1 minute either way reads "Usually within a minute of what it said".
- A route with fewer than 100 checked arrivals in the days shown reads "Not enough checked yet" (at 100, the share is good to about 10 points either way at best).
- The line is about NJ Transit's estimate, never about whether the bus was late against the timetable, which Stats already shows.

## Counting rules
1. Exactly the rules in `docs/ETA_BACKTEST.md`, steps 1b and 2b. The scoring class moves from `scripts/eta-backtest-core.ts` to `src/domain/` unchanged and both the offline tool and the nightly job use it, so there is one set of rules and the offline tool can check the job.
2. Only passes between two GPS fixes are scored. A fix at the stop has no honest later bound.
3. One bus per trip, by the rule in step 1 below. In the first run 18.5% of trips showed more than one bus and were left out, far over the 1% limit in `docs/ETA_BACKTEST.md`, so step 1 comes first. The number of trips whose bus changed is kept with every day.
4. One row per service day, route and lead time (5, 10, 15, 20, 30 minutes): the number of arrivals per half minute of error, from 10 minutes early to 30 minutes late with both ends open, and the number with no usable estimate by reason. "Within 3 minutes" is an error from 180 seconds early up to, not including, 180 seconds late. Days are added up from these counts, never from daily medians. The middle error read from them is good to the half minute, and Stats shows whole minutes. If it falls in an open end, Stats says "Usually more than 30 min later than it said" (or more than 10 min earlier) and never gives a number the counts cannot support. A test compares it with the scorer's own median on the same arrivals.
5. A day counts only when its saves cover it (the backtest's own rule) and at most 5% of them lack the estimates. Days before Dec 26, 2026 are not used: their saves left the estimates out in busy hours, so they would describe quiet hours only.

## How it is built
1. **One bus per trip, in the shared rule** (`src/domain/arrivalConfidence.ts`), as its own reviewed change. Checked on 700 saves (about six hours) of Thursday, Dec 17, 2026: 230 of 1,428 trips showed more than one bus. In 101 of them the second bus sent three readings or fewer, and in the two hours looked at more closely it was usually far from the first, so most look like a bus tagged with the wrong trip for a minute. The app's arrival history mixes the two today. Against the main bus alone, of 41,041 arrivals in that sample 124 moved by more than a minute (118 of them early), 237 appeared only in the mix and 403 went missing: about 2% touched.
   - Rule: the first bus seen on a trip owns it. Another bus's readings are ignored until the owner has been silent for three minutes (`GPS_BRACKET_MS`); then the new bus takes over, and no arrival is ever worked out from one reading of each.
   - It ships before the saved days are replayed into the new arrival history, so they are measured once, by the fixed rule. The estimate scorer then uses the same owner instead of leaving the trip out, and the 1% limit applies to trips whose owner changed more than once.
2. **Move the scorer** to `src/domain/`, no change in results: the first run's saved report must come out equal on the same input.
3. **Nightly job**, built like the train lateness job (`docs/plans/2026-12-26-train-lateness.md`): its own small table, a checkpoint after every step, its own daily allowance, one result file in the archive named by date, method and content hash, and a named reason on `/v1/collection` when it stops. It runs after the bus counts and the train job.
   - Cost: a day is about 2,880 saves and their receipts, so about 5,800 reads; the allowance is 7,200 reads, 300 list calls and 1,000 writes a day. That is about 230,000 reads in 32 days, inside the same shared limit that already stops Stats work before raw saving (`TROUBLE_LEDGER_LIMITS`, #607).
   - A trip's estimates are kept only while it runs. When it ends it becomes counts. **Before building the table, the size of that working state is measured on a real weekday**; if it is over 4 MB, only the 10-minute lead time is kept.
4. **Stats answer and screen.** Totals by route and day only in the public Stats answer, as for the trip count. No trip, bus or stop is in it.

## Other ways looked at
- **Counting inside the no-GPS recount's nightly read**, which already reads every save once: fewer reads, but its working state already fills 9 to 11 of its 16 MB on a weekday, so there is no safe room.
- **Counting live as estimates arrive:** no archive reads, but many more writes in the store that saving depends on, and a mistake could not be recounted.

## Checked before building
- [TransitApp ETA-Accuracy-Benchmark](https://github.com/TransitApp/ETA-Accuracy-Benchmark): no license listed, so read only, nothing copied. It samples estimates by how far away the bus is, allows more error further out, and counts early buses more strictly than late ones, since an early bus is a missed bus. Its limits fall on half minutes, so the rows keep half-minute counts and a score like it can be worked out later without recounting.
- [gtfs-realtime-bindings](https://github.com/MobilityData/gtfs-realtime-bindings) (Apache 2.0): already in Dale. The saves are already decoded, so nothing new is needed.
- Dale's own scorer (#600), archive reader and nightly step runner: reused.

## Not in this plan
- Correcting NJ Transit's times. In the first result buses mostly came one to two minutes later than it said, so a small correction might help, but `docs/ETA_BACKTEST.md` step 3 requires it to win on held-out days first.
