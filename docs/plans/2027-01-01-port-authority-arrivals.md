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

The rule as written below, in Dale's own code, was then run over the same three days for every line Dale follows into the terminal: 2,045 arrivals
on Dec 30 and 31 could be put beside NJ Transit's time, which is 33 seconds later in the middle case on both days (11 to 53 and 14 to 61 in the
middle 80%; buses silent on the ramp: 32 and 24, -8 to 75). For 163 to 166 its counts are in the table. 58 of
3,777 trips were counted twice, by another bus or by a second way in, and keep the first.

## Rule
**"At Port Authority" means the bus reached the terminal's entrance**, about half a minute before the gate by NJ Transit's clock. It is an
estimate from GPS and is marked as one, like every other GPS arrival. It never says which gate, or when the doors opened.
1. Only for a trip whose last stop is the terminal (by place, not by stop ID: the timetable has two IDs for it).
2. The trip must be under way: in the 30 minutes before, the bus had a report more than 1 km from the terminal and nearer to it than to
   the trip's first stop. A bus waiting at the terminal for its next trip, still under the old number, never counts.
3. **Entrance:** the first report inside the building's outline. With a report on the ramps in the 3 minutes before, the time is halfway
   between the two. Otherwise it is the report's own time. The report before it, when within 3 minutes, is kept as the earlier bound.
4. **Silent on the ramp:** the last report is on the ramps and none follows for 3 minutes. The time is that report plus 17 seconds (half
   a usual wait between reports). It counts only when Dale kept hearing other buses the whole time, with no stretch over 90 seconds without
   a new report from that last one through the end of the 3 minutes, so a feed that stopped is never read as buses arriving. A report
   that does come within them from the ramps or the road starts the wait again.
5. The first bus of a trip to arrive counts, once. A real report at the last stop (the rule of today) no longer matters when rule 3 has
   counted the trip, since it comes later.
6. The "drop off" stop just before the last one is not given a time by this rule.

The two outlines are fixed boxes in one small file with their source (the three days above), about 400 by 280 m for the building and
530 by 440 m for the ramps. If the Port Authority moves the ramps (the new terminal is being built beside this one), reports stop landing in
them, arrivals drop, and the check below fails.

## Where it goes
- `src/domain/terminalArrival.ts`: the rule, pure, with its own small carry (times and two flags, no coordinates).
- **Arrival history** (`arrivalConfidence.ts`): saved under its own method letter `t`, ranked below NJ Transit's stop call and above the old GPS
  rule, so the two never mix unseen and a recount can replace them. The history for a stop at the terminal then answers "usually".
- **Buses that already left** (`earlierBuses.ts`): a real time replaces the prediction.
- **Not changed:** the score of NJ Transit's estimates and Stats' late counts (each trip there counts by its most delayed stop, so adding a
  stop would change what the numbers mean from one day to the next), and the rider's own ride guide.

## Order
1. This plan: two outside reviews.
2. The rule with its tests, run over the three saved days on the builder's Mac: the shares above within two points.
3. History and the earlier-buses list, one server change: two outside reviews, `npm run check:real`, deploy, then a day of real arrivals
   compared with this plan. `check:real` fails when a finished weekday has terminal times for under half of its trips.
4. Past days from the private archive, through the existing arrival backfill: dry run first, then apply, back to Nov 9, 2026.
5. A line on Stats, such as how late each line really got to Port Authority, is a new thing on screen: a picture to Jeff first.

No extra NJ Transit request, no new database table, nothing new stored about a rider. At most one more entry per trip and day: 1,000 to 1,300
a weekday over every line that ends at the terminal.

## Way back
The rule sits behind one constant. Off, the last stop counts as it does today, and entries under `t` are left out of answers by their letter
at once. The history keeps one entry per stop and day, the best-ranked one, so a `t` may have taken the place of a GPS arrival at the gate
itself (40 of 1,366 trips on the three days had such a report). So the constant also turns the ranking round: off, `t` ranks last. Running the
same archive backfill (step 4) again then lets each of those GPS arrivals take its place back, through the same one function that adds every
arrival. Nothing has to be deleted first, and the originals are never touched. A test does the whole round trip.

## Limits
- Three weekdays, one of them New Year's Eve. Weekends and the new timetable are checked in step 3.
- NJ Transit's time stamps run about 20 seconds newer than the places they come with (#730). These times keep the same clock as every other
  saved arrival, so they compare fairly with the stops before them.

## Checked before building
- [TransitApp ETA-Accuracy-Benchmark](https://github.com/TransitApp/ETA-Accuracy-Benchmark) and NJ Transit's feeds: neither gives an arrival
  at the terminal; the feed never sends "stopped at".
- Dale's own stop rule (`gpsPasses`): kept for every other stop. Widening its 80 m circle was tried first and rejected: 80 m around the drop-off
  catches 58 of 383 buses and 300 m catches 328, but that circle also takes in the ramp loop, one to three minutes before the entrance.
