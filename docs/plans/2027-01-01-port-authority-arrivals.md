# Plan: real arrival times at Port Authority (D148)

Jeff, Jan 1, 2027: "Do we track actual arrival at port authority vs scheduled?" Then, to working them out from the saved GPS:
"Yes or maybe just consider the last stop or wherever it is we consistently get the last GPS from most buses?"

## Now
The last stop of a trip into New York counts only when a GPS report lands within 80 m of it. The buses lose GPS under the roof, so
almost none do: on 165 and 166 trips, the weekday hours 7 to 9 AM and 5 PM each have no saved arrival there, and "buses that already
left" shows NJ Transit's last prediction instead.

## Measured
All saved positions of 163, 164, 165 and 166 trips into New York (with their lettered variants) on Dec 17, 30 and 31, 2026:
- The last reports fall in one place: where the ramp goes into the terminal, about 130 m from the "Port Authority drop off" stop.
- Most buses have a report at the building, and some go silent on the ramp, one report short of it:

  | Day | Trips | At the building | Silent on the ramp | Together | Dale's code (below) |
  | --- | --- | --- | --- | --- | --- |
  | Dec 17 | 455 | 308 | 56 | 364 (80%) | 363 (80%) |
  | Dec 30 | 485 | 297 | 81 | 378 (78%) | 373 (77%) |
  | Dec 31 | 426 | 309 | 50 | 359 (84%) | 354 (83%) |

  The report before the one at the building came 35 seconds earlier in the middle case and 42 to 43 in nine of ten. Most of the rest go silent
  in the Lincoln Tunnel, and get no time.
- A check by someone else's clock: at the moment a bus is at the entrance, NJ Transit's own arrival time for the last stop is 36
  seconds later in the middle case (14 to 54 seconds in the middle 80%, 238 trips, Dec 30), and 34 (14 to 64, 223 trips) on Dec 31. For
  the buses silent on the ramp, with the time worked out as below: 32 and 21 seconds (-12 to 78).

The table's last column used a 3-minute silence on the ramp. The review asked what a bus does that waits in the terminal and pulls out again: in
30 of 815 cases a bus "silent on the ramp" did report again later. So the silence is now 8 minutes, and a bus that was itself silent for over
8 minutes before it shows up no longer counts as on its way in. With that, in Dale's own code, every line Dale follows into the terminal:

| Day | Trips seen | Timed | Reported again after a ramp time |
| --- | --- | --- | --- |
| Tue Dec 8 | 1,000 | 808 (81%) | 4 of 139 |
| Thu Dec 10 | 1,003 | 808 (81%) | 7 of 159 |
| Sat Dec 12 | 594 | 390 (66%) | 0 of 56 |
| Thu Dec 17 | 1,579 | 1,231 (78%) | 3 of 227 |
| Wed Dec 30 | 1,578 | 1,263 (80%) | 2 of 305 |
| Thu Dec 31 | 1,362 | 1,212 (89%) | 3 of 235 |

- **Dec 8, 10 and 12 were not used to draw the outlines**, and the two ordinary weekdays come out the same. These are days as the archive cuts
  them, 7 PM to 7 PM Eastern; on that Saturday about 89 of the 204 missed trips were still on the road at the cut.
- Against the timetable, over whole Eastern days: 81% of the 1,522 scheduled trips on Dec 17 and 84% on Dec 30.
- NJ Transit's time minus Dale's, 2,009 arrivals on Dec 30 and 31: 33 seconds in the middle case on both days (11 to 53 and 14 to 60 in the middle
  80%); silent on the ramp, 32 and 24 (-7 to 76). Both come from the same GPS, so this shows the two agree, not when the doors opened.
- On Dec 30 and 31 with the 3-minute silence, 58 of 3,777 trips (Dec 17 included) were counted twice, by another bus or a second way in, and keep the first.

## Rule
**"At Port Authority" means the bus reached the terminal's entrance**, about half a minute before the gate by NJ Transit's clock. It is an
estimate from GPS and is marked as one, like every other GPS arrival. It never says which gate, or when the doors opened.
1. Only for a trip whose last stop is the terminal (the timetable build marks such a stop `PABT` by its place; it has two IDs).
2. The trip must be under way: in the 30 minutes before, the bus had a report more than 1 km from the terminal and nearer to it than to
   the trip's first stop, and has not been silent for over 8 minutes since. A bus waiting at the terminal for its next trip, still under the
   old number, never counts. (Only one line, 158, has trips that start within 3 km, 2.8 km out; none starts within 2.)
3. **Entrance:** the first report inside the building's outline. With a report on the ramps in the 3 minutes before, the time is halfway
   between the two. Otherwise it is the report's own time. The report before it, when within 3 minutes, is kept as the earlier bound.
4. **Silent on the ramp:** the last report is on the ramps and none follows for 8 minutes. The time is that report plus 17 seconds (half
   a usual wait between reports). It counts only when Dale kept hearing other buses the whole time, with no stretch over 90 seconds without
   a new report, so a feed that stopped is never read as buses arriving. Another report from the ramps starts the wait again; one from the road
   cancels it. The wait is kept per trip and bus, with the time the feed was last heard, so it goes on across server calls and restarts, and it
   ends only by a report or by the 8 minutes, never because one call held no buses.
   The end of a wait and the arrival it gives are saved in one transaction, as every fold is today, so a crash or a refused save repeats both.
5. The first bus of a trip to arrive counts, once. Of two times for one trip the history keeps the earlier, whichever was saved first, so a bus
   that went silent at 10:00 replaces a second one saved at 10:03 when its 8 minutes are up (`compareArrivals`; a test holds both). A real
   report at the last stop (the rule of today) no longer matters when rule 3 has counted the trip, since it comes later.
6. The "drop off" stop just before the last one is not given a time by this rule.

The two outlines are fixed boxes in one small file with their source (Dec 17, 30 and 31), about 400 by 280 m for the building and
530 by 440 m for the ramps. If the Port Authority moves the ramps (the new terminal is being built beside this one), reports stop landing in
them, arrivals drop, and the check below fails.

## Where it goes
- `src/domain/terminalArrival.ts`: the rule, pure, with its own small carry (per trip and bus: three times and a flag, no coordinates).
- **Arrival history** (`arrivalConfidence.ts`): saved under its own method letter `t`, ranked below NJ Transit's stop call and above the old GPS
  rule, so the two never mix unseen and a recount can replace them. The history for a stop at the terminal then answers "usually".
- **Buses that already left** (`earlierBuses.ts`): a real time replaces the prediction.
- **Not changed:** the score of NJ Transit's estimates and Stats' late counts (each trip there counts by its most delayed stop, so adding a
  stop would change what the numbers mean from one day to the next), and the rider's own ride guide. None of them reads this history, so there is
  nothing to filter; a test holds that. The older arrival table is not fed these times either, since it cannot say how a time was measured.

## Order
1. This plan: two outside reviews.
2. The rule with its tests, run over the six saved days on the builder's Mac: done, the second table.
3. History and the earlier-buses list, one server change: two outside reviews, `npm run check:real`, deploy, then a day of real arrivals
   compared with this plan. `check:real` fails when a finished ordinary weekday has terminal times for under 70% of its scheduled trips: a
   normal day has 81 to 84%, and about 64% if the ramps alone stopped counting.
4. Past days from the private archive, through the existing arrival backfill: dry run first, then apply, back to Nov 9, 2026.
5. A line on Stats, such as how late each line really got to Port Authority, is a new thing on screen: a picture to Jeff first.

No extra NJ Transit request, no new database table, nothing new stored about a rider. At most one more entry per trip and day: 1,000 to 1,300
a weekday over every line that ends at the terminal.

## Way back
The rule sits behind one constant. Off, the last stop counts as it does today, and entries under `t` are left out of answers by their letter
at once. The history keeps one entry per stop and day, the best-ranked one, so a `t` may have taken the place of a GPS arrival at the gate
itself (40 of 1,366 trips on the three days had such a report). So the constant also turns the ranking round: off, `t` ranks last. The
private archive has no end date, so every day can be run again: the same archive backfill (step 4) then lets each of those GPS arrivals take
its place back, through the same one function that adds every arrival. Nothing has to be deleted first, and the originals are never touched. A test does the whole round trip.

## Limits
- Five weekdays, one of them New Year's Eve, and one Saturday, which did less well. Weekends are looked at again with more days in step 4.
- NJ Transit's time stamps run about 20 seconds newer than the places they come with (#730). These times keep the same clock as every other
  saved arrival, so they compare fairly with the stops before them.

## Checked before building
- [TransitApp ETA-Accuracy-Benchmark](https://github.com/TransitApp/ETA-Accuracy-Benchmark) and NJ Transit's feeds: neither gives an arrival
  at the terminal; the feed never sends "stopped at".
- Dale's own stop rule (`gpsPasses`): kept for every other stop. Widening its 80 m circle was tried first and rejected: 80 m around the drop-off
  catches 58 of 383 buses and 300 m catches 328, but that circle also takes in the ramp loop, one to three minutes before the entrance.
