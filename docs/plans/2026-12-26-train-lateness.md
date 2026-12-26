# Plan: how late trains run, by line (E17)

Jeff asked for train lateness on Stats like the buses have. This plan says what the saved data can prove, the counting rules, and the build steps. No new NJ Transit requests: it reads answers Dale already saves.

## What the saved data holds (measured Dec 26, 2026 on the saved answers of service day Wed, Dec 23)
- `rail-getTripUpdates` is saved about every 30 seconds (2,755 answers for the day, 43 MB compressed). Each train lists every stop with NJ Transit's own `delay` in seconds, the time, the scheduled time and the track.
- 749 trains on that service date. 10 were marked canceled. 3 had a skipped stop, 1 of them the last stop.
- A finished train stays in the feed for a short while with its real times. In one hour read at full detail, all 42 trains that left the feed had a last-stop time that had already passed. Reading only one answer every 5 minutes missed 3 of those 42 and was off by up to 325 seconds, so sampling is not good enough: every saved answer is read.
- The Princeton Shuttle reports a delay of exactly 0 at every stop of all 89 trains. That can't be told apart from "not measured", so it is not shown as "on time". No other line does this.
- One train had no line. It is counted as "line unknown" and never guessed.
- In 383 answers across that service day the feed's own clock (`header.timestamp`) always moved forward and was at most 20 seconds behind the save. The last train arrived at 1:26 AM.
- The train number (the entity's `id`, the same as the vehicle label) was there for all 798 trains and never appeared twice in one answer. The `trip_id` was empty for 3 trains, and 2 of those were in the same answers, so `trip_id` cannot tell trains apart.
- Just after midnight, 6 of the next morning's trains were listed with their stops in the wrong order for about 5 minutes, then corrected. So the last stop is the one with the latest scheduled time, not the last one in the list.
- No train's list got shorter during its run.
- Every train in those 383 answers (28,642 entries) had a `start_date` and at least one stop.

## What riders get
On Stats, a **Trains** part under the bus numbers, one row per line, for the same day choices the bus numbers use:
- on time, median minutes late, and "9 in 10 within N min", out of the trains measured
- counts for trains measured, not measured, cut short and canceled, and "line unknown" when it is not zero, so the counts add up to the trains NJ Transit reported

The line's own color, as on the live map. A line whose delays were all exactly 0 (rule 7) says "Not known: every delay NJ Transit sent was exactly 0". Every string in English and Spanish. The layout is checked in the real app with real numbers, and Jeff sees that picture.

## Counting rules
Answers are always read in the order they were saved. The archive's names start with the save time, so single files and packs are sorted by it before reading, and a restart goes on from the last name read. An answer is used only if its feed time (`header.timestamp`) is later than that of the last one used. A repeated, frozen or older answer is skipped as a whole. "Newest" below means the last answer used, and rules that look back ("was listed earlier") can rely on every earlier answer having been read first.

"Delay" always means NJ Transit's `delay` for a stop, or `time` minus `scheduledTime` when `delay` is missing. With neither, the stop has no delay. Every rule below uses this one meaning.

1. A train is one train number (the entity's `id`) on one `start_date`, never the `trip_id`. Its last stop is the listed stop with the latest scheduled time. Its day D is that service date, so a 12:40 AM train belongs to the evening before. Day D is read from 4:00 AM Eastern on D to 4:00 AM Eastern on D+1, keeping only trains whose `start_date` is D. If a train of day D is still listed and not finished at 4:00 AM, reading goes on until none is left, and never past 6:00 AM; a train still running then is "not measured". An entry with no `start_date` belongs to no day: it is counted on the health page and makes the day partial (rule 9). Both ends exist once on clock-change days, when the window is 23 or 25 hours.
2. Lateness is the delay at the last stop the train served, from the newest answer that lists that stop, and only if that stop's time had passed in it (`arrival.time <= header.timestamp`). If a newer answer moves the stop back into the future, the earlier "arrived" reading is dropped. An estimate for a stop still ahead is never counted as a result.
3. "On time" means no more than 5 minutes 59 seconds late at the last stop. That is NJ Transit's own rule: "A train is reported late if it arrives at its final station stop more than 5:59 minutes later" ([its April 2026 board report](https://content.njtransit.com/sites/default/files/board/edreport/edreport-April-2026.pdf)). The delay is in whole seconds, so 359 is on time and 360 is late.
4. Trains whose last stop was never seen reached count as "not measured", with the number shown. They are never on time and never dropped silently.
5. Canceled means the newest answer that lists the train marks it canceled. It counts in "canceled" only, not in the lateness numbers. A canceled train that comes back is a normal train.
6. "Cut short" means the train's last planned stop is marked skipped in the newest answer, or was listed earlier and is gone while the train still lists other stops. A train that had already reached its last planned stop by rule 2 is finished: that stop dropping off the list, or an empty stop list, changes nothing. Passed stops stay in the list, so a missing one means a change. If a stop with the same or a later scheduled time takes its place, the list was corrected and the train is not cut short. A cut-short train has its own count and is in neither the on-time share nor the median and "9 in 10". If the stop comes back, the train is normal again. Step 1 checks every such train of three saved days by hand.
7. A line's lateness is "not known" for a day when it has at least one train with a delay value and every delay value of its trains that ran is exactly 0. Cut-short trains ran, so their delays are part of the test. Zeros alone can't show whether the trains were on time to the second or nobody measured them, so Dale claims neither: the trains that would have been "measured" count as "not measured" that day, and the cut-short and canceled counts stay as they are. The cost is that a truly perfect day on a line with very few trains is left out, and the day count shows that. Canceled trains and stops without a delay value are left out of the test, so each train's record keeps "had a delay" and "had one that was not 0", and the line is judged at the end of the day over the trains that ran. The rule looks at the data, not at a list of names, so it ends by itself if real delays arrive. Each line and day stores its answer (known, not known, or no train with a delay). Over several days, on time, the median and "9 in 10" come only from the known days, and the row says how many ("known for 5 of 7 days"). The train counts add up all the days, known or not, so they still match the trains NJ Transit reported.
8. Early is early: a negative delay at the last stop is kept as it is and counts as on time.
9. A day counts as complete only when the feed's own times have no gap over 10 minutes inside the 4:00 AM to 4:00 AM window, both ends included, and no entry was without a `start_date`. Using the feed's times also catches a feed that keeps answering with an old, frozen copy. Otherwise the day shows as partial, with its real hours or, when the hours are full, with the number of entries that had no date.
10. Scheduled trains that never appear in the feed are not called canceled. Counting them needs the timetable of that date and is left out here; the screen says "trains NJ Transit reported".
11. The median and "9 in 10" of several days come from added-up counts, never from the days' own medians. Each line and day keeps the number of trains per minute of lateness: early (below 0 seconds), then whole minutes rounded down (0 to 59 seconds is 0, 340 seconds is 5), 0 to 120, then "over 120" (121 minutes or more). On time is early plus minutes 0 to 5, which is exactly 359 seconds or less, so it needs no count of its own. Both numbers are the nearest-rank train in those counts. The two open ends are shown as limits, never as a made-up number:
    - median: "early", "N min late" (0 is "under 1 min late") or "more than 2 hours late"
    - "9 in 10": the top of that minute, so it is never too low: "9 in 10 early", "9 in 10 within N+1 min" or "9 in 10: some more than 2 hours late"

## How it is built
1. **Counting rules (pure TypeScript in `src/domain/`).** A small fold over decoded answers, tests first, one per rule, plus a repeated answer, files handed over out of order (sorted first, same result), an answer with an older feed time (skipped), a frozen feed, a train still running at 4:00 AM, a missing `delay` with both times there, an entry with no `start_date` before a restart, a time that moves back into the future, two trains with an empty `trip_id`, stops in the wrong order, a restart in the middle of a day, two answers with the same feed time (the first saved is used), a last stop that drops off after arrival, an empty stop list, a canceled train with a delay on a line that otherwise sends only 0, a median in each open end, and both clock-change days. Then a run over three saved days on this Mac, checked by hand for ten trains against the raw answers. Once a full month is counted, Dale's on-time share is set beside NJ Transit's published share for the same month as an outside check; a gap over 3 points is explained before the numbers go on screen.
2. **Nightly job in the Worker.** Reads the finished day's saved originals with the reader the ghost-bus count already uses (single files and packs, hash checked), a bounded number per step.
   - After every step it saves everything needed to go on in one write: the place in the archive, the last feed time used, the record of every train so far, the gap state, and the count of entries with no `start_date`. A restart goes on from there and loses or repeats nothing.
   - The Stats rows (one per line and day, with the counts of rule 11) are written once, together, after the last step, replacing any earlier rows of that day. Until then the day is not shown. A day run twice gives the same numbers.
   - One compact result file goes to the private archive. Its name holds the date, the method version and the hash of its content, so an equal result is not written again and a different one never overwrites the first.
   - It has its own daily allowance. A hash-checked single file costs two reads (the file and its receipt), so an unpacked day is about 5,600 reads and 90 list calls. Packed, it is about 200 reads. The allowance is one day's real need, measured in step 1, plus a quarter for retries. It never takes from the bus counts' allowance, the bus counts run first each night, and running out is reported on `/v1/collection`.
   - Writes are small: about 30 steps of 100 answers, so about 30 checkpoint writes, one Stats row per line (about 13) and one file for the archive with its receipt, under 100 in all against the shared 1,000,000 a day. Each one is still reserved first from the same shared daily write count and archive limits everything else uses, through the spare-room check that keeps back what saving raw data needs. If a reservation is refused, the job stops for the night, reports which limit it was, and goes on from its saved place the next night.
   - Memory: one decoded answer (72 KB) and one small record per train of the day (about 750).
   - Older days, back to the first saved train updates, wait until `rail-getTripUpdates` is saved in packs. Already saved single files stay as they are, so those days cost the full 5,600 reads each: one older day a night at most, inside the same allowance, newest first, and only after the newest day is done.
3. **Stats screen.** The Trains part above in English and Spanish, from the public Stats answer, by line only. Train numbers are not published there.

## Risks
- The job writes to the store the bus numbers use. It gets its own table; the bus tables are not touched. Two outside reviews, as for all history work.
- NJ Transit may stop sending `delay`. Then `time` minus `scheduledTime` takes its place (see "Delay" above); if neither is there the train is "not measured".
- Stops in the feed carry the timetable of that day, so a weekly timetable switch needs no special handling.

## Checked before building
- [NJ Transit's board reports](https://content.njtransit.com/sites/default/files/board/edreport/edreport-April-2026.pdf): public, monthly PDFs, no daily numbers by line. Used as the outside check, not as the source.
- [gtfs-realtime-bindings](https://github.com/MobilityData/gtfs-realtime-bindings) (Apache 2.0, kept up by MobilityData): already in Dale and reads these answers. No new dependency.
- [TransitApp ETA-Accuracy-Benchmark](https://github.com/TransitApp/ETA-Accuracy-Benchmark) (no license listed): scores predictions, not finished arrivals, so it fits the estimate score (E1), not this.
- Dale's own archive reader and step runner for the ghost-bus count: reused.

## Not in this plan
- Lateness at each station, and "this train is usually N minutes late" on the train cards. Both can come from the same result files later.
- Light rail and PATH.
