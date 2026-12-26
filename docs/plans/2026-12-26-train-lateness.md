# Plan: how late trains run, by line (E17)

Jeff asked for train lateness on Stats like the buses have. This plan says what the saved data can prove, the counting rules, and the build steps. No new NJ Transit requests: it reads answers Dale already saves.

## What the saved data holds (measured Dec 26, 2026 on the saved answers of service day Wed, Dec 23)
- `rail-getTripUpdates` is saved about every 30 seconds (2,755 answers for the day, 43 MB compressed). Each train lists every stop with NJ Transit's own `delay` in seconds, the time, the scheduled time and the track.
- 749 trains on that service date. 10 were marked canceled. 3 had a skipped stop, 1 of them the last stop.
- A finished train stays in the feed for a short while with its real times. In one hour read at full detail, all 42 trains that left the feed had a last-stop time that had already passed. Reading only one answer every 5 minutes missed 3 of those 42 and was off by up to 325 seconds, so sampling is not good enough: every saved answer is read.
- The Princeton Shuttle reports a delay of exactly 0 at every stop of all 89 trains. That is "not measured", not "on time". No other line does this.
- One train had no line. It is counted as "line unknown" and never guessed.

## What riders get
On Stats, a **Trains** part under the bus numbers, one row per line: trains measured, on time, median minutes late, "9 in 10 within N min", and canceled, for the same day choices the bus numbers use. The line's own color, as on the live map. Lines without real delay reports say "NJ Transit doesn't report delays for this line". The layout is checked in the real app with real numbers, and Jeff sees that picture.

## Counting rules
1. A train is one `trip_id` on one `start_date`. Its day is that service date, so a 12:40 AM train belongs to the evening before.
2. Lateness is the delay at the last stop the train served, from the newest answer in which that stop's time had passed (`arrival.time <= header timestamp`). An estimate for a stop still ahead is never counted as a result.
3. "On time" means no more than 5 minutes 59 seconds late at the last stop. That is NJ Transit's own rule: "A train is reported late if it arrives at its final station stop more than 5:59 minutes later" ([its April 2026 board report](https://content.njtransit.com/sites/default/files/board/edreport/edreport-April-2026.pdf)). The delay is in whole seconds, so 359 is on time and 360 is late.
4. Trains whose last stop was never seen reached count as "not measured", with the number shown. They are never on time and never dropped silently.
5. Canceled means NJ Transit marked the train canceled in the newest answer that lists it. It counts in "canceled" only, not in the lateness numbers. A canceled train that comes back is a normal train.
6. A train whose last stop was skipped is measured at the last stop it did serve and counted as "cut short", separate from on time.
7. A line where every train of the day reports exactly 0 at every stop is "not measured" for that day. The rule looks at the data, not at a list of names, so it ends by itself if NJ Transit starts reporting.
8. Early is early: a negative delay at the last stop is kept as it is and counts as on time.
9. A day counts only when its saved answers have no gap over 10 minutes between 4:00 AM and 2:00 AM Eastern the next day. Otherwise the day shows as partial with its real hours.
10. Scheduled trains that never appear in the feed are not called canceled. Counting them needs the timetable of that date and is left out here; the screen says "trains NJ Transit reported".

## How it is built
1. **Counting rules (pure TypeScript in `src/domain/`).** A small fold over decoded answers, tests first, one per rule, plus a repeated answer, answers out of order, and both clock-change days. Then a run over three saved days on this Mac, checked by hand for ten trains against the raw answers. Once a full month is counted, Dale's on-time share is set beside NJ Transit's published share for the same month as an outside check; a gap over 3 points is explained before the numbers go on screen.
2. **Nightly job in the Worker.** Reads the finished day's saved originals with the reader the ghost-bus count already uses (single files and packs, hash checked), a bounded number per step, with the place saved between steps. The result is one small table row per line and day in the Stats store, plus one compact result file in the private archive with its method version. The numbers come out again the same if a day is run twice.
   - It has its own daily allowance, measured in step 1 and set to about twice the need. About 2,800 file reads a day now, about 100 once saves are packed. It never takes from the bus counts' allowance, and running out is reported on `/v1/collection`.
   - Memory: one decoded answer (72 KB) and one small record per open train.
   - Older days back to the first saved train updates are then counted a few a night, newest first.
3. **Stats screen.** The Trains part above, from the public Stats answer, by line only. Train numbers are not published there.

## Risks
- The job writes to the store the bus numbers use. It gets its own table; the bus tables are not touched. Two outside reviews, as for all history work.
- NJ Transit may stop sending `delay`. Then `time` minus `scheduledTime` gives the same number; if neither is there the train is "not measured".
- Stops in the feed carry the timetable of that day, so a weekly timetable switch needs no special handling.

## Not in this plan
- Lateness at each station, and "this train is usually N minutes late" on the train cards. Both can come from the same result files later.
- Light rail and PATH.
