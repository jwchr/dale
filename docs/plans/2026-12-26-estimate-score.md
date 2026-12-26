# How good NJ Transit's arrival times are, by route (E1, D102)

Owner request: D102, item 2 (Jeff, Dec 10, 2026) asks for a score of NJ Transit's arrival estimates by route on Stats, next to the count of scheduled trips that showed up. The count is live. This is the plan for the score. Risky (reads the private archive, writes to the live store): two outside reviews.

## What you will see
On Stats, one line per route, for example: **"When NJ Transit says 10 minutes: 79% came within 3 minutes. Usually 1 min later than it said."** with the number of arrivals checked and the days they cover. One line, not a new screen. It sits in the route's "Your lines yesterday" section: that day's score, as E1 asks, and next to it the last 28 days. A real screenshot goes to Jeff before it is live.

- "Usually" is the middle error, in whole minutes. Under 1 minute either way reads "Usually within a minute of what it said".
- A route with fewer than 100 checked arrivals in the days shown reads "Not enough checked yet" (at 100, the share is good to about 10 points either way at best).
- The line is about NJ Transit's estimate, never about whether the bus was late against the timetable, which Stats already shows.

## Counting rules
1. Exactly the rules in `docs/ETA_BACKTEST.md`, steps 1b and 2b. The scoring class moves from `scripts/eta-backtest-core.ts` to `src/domain/` unchanged and both the offline tool and the nightly job use it, so there is one set of rules and the offline tool can check the job.
2. Only passes between two GPS fixes are scored. A fix at the stop has no honest later bound.
3. Each bus on a trip is followed by itself, by the rule in step 1 below, and the first one at a stop counts. In the first run 18.5% of trips showed more than one bus and were left out, far over the 1% limit in `docs/ETA_BACKTEST.md`, so step 1 comes first. NJ Transit's estimate names the trip, not the bus, so a trip is still left out when a second bus also passed 5 or more of its stops (16 of 1,428 trips, 1.1%, in the sample below). That number is kept with every day. The 1% limit was there because mixed buses could make up a pass; once step 1 ends the mixing, a day counts while at most 5% of its trips are left out this way.
4. One row per service day, route and lead time (5, 10, 15, 20, 30 minutes):
   - arrivals per half minute of error, in seconds: below -600; then [-600, -570), [-570, -540) and so on up to [1,770, 1,800); then 1,800 and up;
   - its own count of arrivals "within 3 minutes", an error from -180 to +180 seconds with both ends in, the same test as the scorer (`scoreNjtEstimates` in `src/domain/etaBacktest.ts`), because half-open rows would put exactly +180 outside;
   - arrivals with no usable estimate, by reason.

   Days are added up from these counts, never from daily medians. "Usually" comes from the row that holds the middle arrival (the lower one of two). Rows from -60 up to +60 read "within a minute". Any other row lies wholly inside one rounded minute, since its edges are half minutes: 60 to 90 seconds is 1 minute, 90 to 150 is 2. The two end rows read "Usually 30 min or more later than it said" and "Usually more than 10 min earlier". A test compares the shown words with the scorer's own middle error, rounded the same way, on the same arrivals, exact edges included.
5. A day counts only when its saves cover it (the backtest's own rule) and at most 5% of them lack the estimates. Days before Dec 26, 2026 are not used: their saves left the estimates out in busy hours, so they would describe quiet hours only.

## How it is built
1. **Two buses on one trip, in the shared rule** (`src/domain/arrivalConfidence.ts`), as its own reviewed change. Checked on 700 saves (about six hours) of Thursday, Dec 17, 2026: 230 of 1,428 trips showed more than one bus. In 101 of them the second bus sent three readings or fewer, so most look like a bus tagged with the wrong trip for a minute. The app's arrival history mixes the two today.
   - Rule: each bus is followed by itself, so no arrival is ever worked out from one reading of each, and the first bus at a stop counts. Nobody has to decide which bus is the real one: a wrong bus that never reaches the stops adds nothing, and a real swap loses nothing.
   - Measured against the busiest bus alone, which passed 5,358 stops on those trips:

     | Rule | Stops passed | Moved over 1 min | Extra | Lost |
     | --- | --- | --- | --- | --- |
     | Mixed (today) | 4,928 | 141 | 111 | 541 |
     | First bus owns the trip until 3 quiet minutes (this plan's first idea) | 4,888 | 99 | 83 | 553 |
     | **Each bus by itself, first at a stop counts** | 5,458 | 143 | 100 | 0 |

     The cost is a wrong bus that really drives past the trip's stops ahead of the right one: its earlier time is the one kept. "Moved" and "extra" include real swaps, where the busiest bus alone is not the truth, so they are upper limits.
   - It ships before the saved days are replayed into the new arrival history, so they are measured once, by the fixed rule.
2. **Move the scorer** to `src/domain/`, no change in results: the first run's saved report must come out equal on the same input.
3. **Nightly job**, built like the train lateness job (`docs/plans/2026-12-26-train-lateness.md`): its own small table, a checkpoint after every step, its own daily allowance, one result file in the archive named by date, method and content hash, and a named reason on `/v1/collection` when it stops. It runs after the bus counts and the train job.
   - Cost: a day is about 2,880 saves and their receipts, so about 5,800 reads; the allowance is 7,200 reads, 300 list calls and 1,000 writes a day. That is about 230,000 reads in 32 days, inside the same shared limit that already stops Stats work before raw saving (`TROUBLE_LEDGER_LIMITS`, #607). The quarter-hour packs (G4) hold NJ Transit's raw answers, not these decoded saves, so they would not lower it.
   - A trip's estimates are kept only while it runs. When it ends it becomes counts. It ends at its last stop or 3 hours after its scheduled end, whichever is first (the backtest's own rule), and whatever is left becomes counts when the service day closes, so a bus that goes quiet leaves nothing behind. **Before building the table, the size of that working state is measured on a real weekday**; if it is over 4 MB, only the 10-minute lead time is kept. The job never runs while a bus recount is unfinished, and clears its working state when a day is done, so the two never fill the store at the same time.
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
