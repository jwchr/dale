# How good NJ Transit's arrival times are, by route (E1, D102)

Owner request: D102, item 2 (Jeff, Dec 10, 2026) asks for a score of NJ Transit's arrival estimates by route on Stats, next to the count of scheduled trips that showed up. The count is live. This is the plan for the score. Risky (reads the private archive, writes to the live store): two outside reviews.

## What you will see
On Stats, one line per route, for example: **"When NJ Transit says 10 minutes: 79% came within 3 minutes. Usually came 1 min later."** with the number of arrivals checked and the days they cover. One line, not a new screen. It sits in the route's "Your lines yesterday" section: that day's score, as E1 asks, and next to it the last 28 days. A real screenshot goes to Jeff before it is live.

- "Usually" is the middle error, in whole minutes. Under 1 minute either way reads "Usually within a minute of what it said".
- A route with fewer than 100 checked arrivals in the days shown reads "Not enough checked yet" (at 100, the share is good to about 10 points either way at best).
- The line is about NJ Transit's estimate, never about whether the bus was late against the timetable, which Stats already shows.

## Counting rules
1. Exactly the rules in `docs/ETA_BACKTEST.md`, steps 1b and 2b. The scoring class moves from `scripts/eta-backtest-core.ts` to `src/domain/`, rule 3 is then added to it, and both the offline tool and the nightly job use it, so there is one set of rules and the offline tool can check the job.
2. Only passes between two GPS fixes are scored. A fix at the stop has no honest later bound.
3. Each bus on a trip is followed by itself, so no pass is worked out from two buses. **When the trip ends, only the bus that passed the most of its stops is scored** (on a tie, the one seen first). The app's live history has to keep the first bus at a stop, because it can't know which bus will go on; the score is worked out afterwards, so it can wait. A wrong bus that passes a few stops ahead of the right one then changes nothing, and a single fix it leaves at a stop can't take the place of a pass between two fixes.
   - NJ Transit's estimate names the trip, not the bus, so a trip is left out when a second bus also passed 5 or more of its stops (16 of 1,428 trips, 1.1%, in the sample below). That number is kept with every day.
   - In the first run 18.5% of trips showed more than one bus and all were left out. The 1% limit in `docs/ETA_BACKTEST.md` was there because mixed buses could make up a pass; with that ended, a day counts while at most 5% of its trips are left out.
4. One row per service day, route and lead time (5, 10, 15, 20, 30 minutes):
   - arrivals per half minute of error, the same way on both sides of zero: by the size of the error in seconds, [0, 30), [30, 60) and so on, once for late (zero included) and once for early, with one end row for 1,800 and up late and one for 600 and up early. So exactly 60 seconds late and exactly 60 seconds early fall in matching rows;
   - its own count of arrivals "within 3 minutes", an error from -180 to +180 seconds with both ends in, the same test as the scorer (`scoreNjtEstimates` in `src/domain/etaBacktest.ts`), because these rows would put exactly 180 outside;
   - arrivals with no usable estimate, by reason.

   Days are added up from these counts, never from daily medians. "Usually" comes from the row that holds the middle arrival. Sizes under 60 seconds read "within a minute". Any other row lies wholly inside one rounded minute, since its edges are half minutes: 60 up to 90 seconds is 1 minute, 90 up to 150 is 2, early or late. The two end rows read "Usually came 30 min or more later" and "Usually came 10 min or more earlier".

   With an even number of arrivals there are two middle ones. The scorer (`quantile` in `src/domain/etaBacktest.ts`) averages them; rows can't, so the words use the lower of the two, the arrival at place ceil(n / 2) from the earliest. A test compares the words with that arrival's own error on the same arrivals, on both sides of zero, with exact edges and with odd and even counts.
5. A service day counts only when three things hold: its whole span plus three hours lies inside the archive days read (the backtest's own rule, which looks at dates only); its saves leave no gap longer than 10 minutes anywhere in that span, a check the nightly job adds, because the backtest's rule can't see a poll that was never saved; and at most 5% of its saves lack the estimates. A day that fails is left out whole, never shown as a full day. Days before Dec 26, 2026 are not used: their saves left the estimates out in busy hours, so they would describe quiet hours only.

## How it is built
1. **Two buses on one trip, in the shared rule** (`src/domain/arrivalConfidence.ts`), as its own reviewed change. Checked on 700 saves (about six hours) of Thursday, Dec 17, 2026: 230 of 1,428 trips showed more than one bus. In 101 of them the second bus sent three readings or fewer, so most look like a bus tagged with the wrong trip for a minute. The app's arrival history mixes the two today.
   - Rule: each bus is followed by itself, so no arrival is ever worked out from one reading of each, and the first bus at a stop counts. Nobody has to decide which bus is the real one: a wrong bus that never reaches the stops adds nothing, and a real swap loses nothing.
   - Measured against the busiest bus alone, which passed 5,358 stops on those trips:

     | Rule | Stops passed | Moved over 1 min | Extra | Lost |
     | --- | --- | --- | --- | --- |
     | Mixed (today) | 4,928 | 141 | 111 | 541 |
     | First bus owns the trip until 3 quiet minutes (this plan's first idea) | 4,888 | 99 | 83 | 553 |
     | **Each bus by itself, first at a stop counts** | 5,458 | 143 | 100 | 0 |

     The cost is a wrong bus that really drives past the trip's stops ahead of the right one: its earlier time is the one kept. "Moved" and "extra" include real swaps, where the busiest bus alone is not the truth, so they are upper limits. Without the 16 trips where a second bus passed 5 or more stops, 20 passes moved and 56 were extra, out of 4,789 on the two-bus trips and about 42,000 on all trips. That is small enough for the app's history, which shows the middle of many days. The score does not take even that: it uses rule 3.
   - The same change stops counting a bus before its trip can have started (NJ Transit's buses report under their next trip 30 minutes to 3 hours early). On the same day that takes passes from 41,571 to 50,125, so the Dec 26 scores will move when they are run again.
   - It ships before the saved days are replayed into the new arrival history, so they are measured once, by the fixed rule.
2. **Move the scorer** to `src/domain/`, no change in results: the code as it stands after step 1 and the moved code must give equal reports on the same saves. (The Dec 26 report itself was made before step 1, so it is not the yardstick.)
3. **Add rule 3 to the moved scorer**, as its own change: passes kept per bus, only the busiest bus scored, a trip left out when a second bus passed 5 or more of its stops, and 5% in place of the 1% limit. It is run again on Dec 14 to 19, and the new report, with the share of trips left out each day, goes into `docs/ETA_BACKTEST.md` before the job is built.
4. **Nightly job**, built like the train lateness job (`docs/plans/2026-12-26-train-lateness.md`): its own small table, a checkpoint after every step, its own daily allowance, one result file in the archive named by date, method and content hash, and a named reason on `/v1/collection` when it stops. It runs after the bus counts and the train job.
   - Cost: a day is about 2,880 saves and their receipts, so about 5,800 reads; the allowance must fit two such days, like the train count's 20,000 reads, 600 list calls and 2,500 writes a day (its first 7,200 reads had no room for a leftover day, Dec 27). That is about 230,000 reads in 32 days, inside the same shared limit that already stops Stats work before raw saving (`TROUBLE_LEDGER_LIMITS`, #607). The quarter-hour packs (G4) hold NJ Transit's raw answers, not these decoded saves, so they would not lower it.
   - A service day is read from 3:00 AM to 8:15 AM the next day (the timetables run from 3:55 AM to 4:59 AM, plus three hours), and is ready at 8:30 AM.
   - Checked Jan 1, 2027 on the real saves of Dec 26 to 30: the job counted 128,069 arrivals at 10 minutes, 104,637 of them within 3 minutes; the offline tool 128,072 and 104,636. Trips left out agree within one a day. A day took 133 to 141 steps and about 9,250 reserved reads.
   - A trip's estimates are kept only while it runs. When it ends it becomes counts. It ends at its last stop or 3 hours after its scheduled end, whichever is first (the backtest's own rule), and whatever is left becomes counts when the service day closes, so a bus that goes quiet leaves nothing behind. The size of that working state was measured on a real weekday before the table was built (Dec 29, 2026): at most 0.7 MB packed (3.2 MB unpacked), under the 4 MB set here, so all five lead times are kept. To stay that small a trip's estimates also become counts once the day's saves are three hours past its last scheduled stop. As built, the nightly job also closes a trip half an hour past its last scheduled stop when its bus has passed no stop for as long, which the offline tool does not do, so the last stops of a bus stuck that long are left out. Over Dec 26 to 30 the two differed by 3 of 128,072 arrivals at 10 minutes. The job never runs while a bus recount is unfinished, and clears its working state when a day is done, so the two never fill the store at the same time.
5. **Stats answer and screen.** Totals by route and day only in the public Stats answer, as for the trip count. No trip, bus or stop is in it. An older app refuses an answer with a part it does not know, so the score is sent only to an app that asks for it, as with the trains, and the server goes live before the screen.

## Other ways looked at
- **Counting inside the no-GPS recount's nightly read**, which already reads every save once: fewer reads, but its working state already fills 9 to 11 of its 16 MB on a weekday, so there is no safe room.
- **Counting live as estimates arrive:** no archive reads, but many more writes in the store that saving depends on, and a mistake could not be recounted.

## Checked before building
- [TransitApp ETA-Accuracy-Benchmark](https://github.com/TransitApp/ETA-Accuracy-Benchmark): no license listed, so read only, nothing copied. It samples estimates by how far away the bus is, allows more error further out, and counts early buses more strictly than late ones, since an early bus is a missed bus. Its limits fall on half minutes, so the rows keep half-minute counts and a score like it can be worked out later without recounting.
- [gtfs-realtime-bindings](https://github.com/MobilityData/gtfs-realtime-bindings) (Apache 2.0): already in Dale. The saves are already decoded, so nothing new is needed.
- Dale's own scorer (#600), archive reader and nightly step runner: reused.

## Not in this plan
- Correcting NJ Transit's times. In the first result buses mostly came one to two minutes later than it said, so a small correction might help, but `docs/ETA_BACKTEST.md` step 3 requires it to win on held-out days first.
