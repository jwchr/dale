# Plan: arrival history kept by day (G9, F2, G5)

Roadmap items approved under D108: **G9** "one small row per measured arrival, with a method version", which is also the
lasting fix for **F2** (room), and **G5** "Measured on N of the last M scheduled days". Owner's words, Dec 25, 2026:
"Instead of putting in warnings, how about you just fix the underlying issue?" (D121 raised a limit; this removes the cause.)

## What is wrong now
`dale_arrival_rows` holds one JSON row per route, direction, day type and hour. Each cell (one stop at one scheduled minute)
is a finished histogram: 32 counts, a bitmap of dates, and three records.
1. **It is large.** `/v1/collection`, Dec 25, 7:30 PM ET: 411,213 cells, 2,515,720 arrivals, 134.7 MB, so 54 bytes an arrival
   and 327 bytes a cell. Most of that is the fixed frame of a cell, not arrivals.
2. **It cannot be corrected or regrouped.** The cell does not say which day had which delay. A better method, a wrong day type
   (Christmas Eve 2026 was saved under Sunday) or leaving out holidays and storm days (G7) each need a full replay.
3. **It cannot say what it missed.** Nothing records on which days a trip was scheduled, and the app knows only the current
   schedule, so a true "of M scheduled days" cannot be shown.

## Why not literally one database row per arrival
A coming weekday (Dec 28) has 158,918 scheduled stop times, a Saturday 97,375, a Sunday 73,327 (counted in the live
schedule 46de297361cf). One SQL row each would be up to 159,000 writes a day and well over 50 bytes a row with its key. The
same facts packed by hour keep every arrival separate at a small part of the cost.

## Design
**One new table**, `dale_arrival_days`: key (route, direction, hour, month); body JSON:
- `slots`: `schedMinute|stopId` to a string of entries, one per service date, nine characters each (built in step 1): day of the month,
  method (1 character), scheduled second of the minute (1 character), seconds late or early, and the seconds since the earlier sample
  when known. 83% of the corridor's scheduled times are not on a whole minute, so without that second a record's clock time could be
  off by up to 59 seconds. It is kept with the arrival, so a schedule change within a month cannot change an older arrival's time.
- After that string, in the same slot (so its name is stored once): the dates the slot was scheduled, as one 31-bit number per service that served it (service names are listed once per
  row). It is kept per slot, not per service, because a new schedule can add or drop a stop time while the service keeps its name.
  The arrival time is the scheduled time (GTFS noon minus 12 hours, the same `tripTimeAt` rule, so
  clock changes are right) plus the delay, to the second, and is not stored.
- Day type is not in the key. Each slot names its service, and a small `dale_arrival_dates` table holds one row per date with each service's day type.
  A wrong day type is then one row to fix, never a replay. Checked in the live schedule, Dec 23 to Jan 22: no date mixes two day types
  across the corridor's 43 services, but the key would allow it. If two services share a slot on one date, the first by name counts.

**Methods**: `s` NJ Transit's own stopped-at sample, `g` GPS estimate (version 1). A later method gets a new letter. One date has one
entry per slot, and one fixed rule picks it, whatever the order or grouping of the batches:
1. The method ranked higher wins. Today `s` ranks above `g`, because it is NJ Transit's own report of the bus at the stop; a new letter gets
   its rank when it is added.
2. With the same method the earlier arrival wins. This covers two buses of one route in one scheduled minute at one stop.
3. With the same arrival time too, the earlier scheduled second wins, then the smaller sample gap (none given counts as the largest). Two
   entries equal in all of these are the same entry.
So the live fold and a replay always end the same, and running either twice changes nothing. The old table kept whichever came first, so
such pairs can differ from it; the comparison counts them as their own explained kind.

**Reading.** `answer()` reads the slot from each month's row with SQLite's own `json_extract`, so a whole row is never parsed for one card, picks the dates of the asked day type and builds the
same histogram, records and counts through the existing `bucketIndex` and `summarize` rules. The public answer keeps its shape and
gains one optional field, `scheduledDays: {measured, scheduled, from, to}`. An app that does not know the field ignores it, and an app
that gets no field shows today's text.

**M, scheduled days.** Dates of that day type on which the slot was scheduled, over the last 60 days ending at the last finished
service date. The span starts later if history began later, and right after the newest date in it whose schedule is not available, so one
old missing schedule never blanks the line for good. N counts measured dates in the same span. The field is left out for
pooled "this hour" answers, which mix several slots.
- The fold adds its own date for the slots it writes. Then **one pass per service date** adds that date to every slot that could
  have been measured, with exactly the rules of `arrivalEvents` (corridor line, service active, trip names right, NJ Transit's own time).
  A trip's first stop is included: a GPS pass is never counted there, but NJ Transit's own stopped-at sample can be. It creates a row or a slot that does not exist yet, so an hour
  with no measured arrival at all still counts its scheduled dates.
- The pass runs at the start of the date (and yesterday's, if unfinished), because the next weekly schedule no longer has the days before it.
  It keeps its place in the date's row and running it twice changes nothing. The date counts in M only once finished: its last scheduled stop plus
  3 hours (`MAX_LATE_SECONDS`, saved as `lastAt`) has passed and the fold's checkpoint is past that moment, so trips after midnight are in.
- On screen (history card and dashboard range): "Measured on 14 of the last 17 scheduled days". It never says a bus did not run:
  a day can be missing because NJ Transit sent no GPS or Dale saved none. Missing days are never put in the histogram.

**Size** (measured with a trial encoder on made-up delays: 8.3 bytes an arrival at 6 days a slot, 6.2 at 60 days, slot name
included; method, second and sample gap add about 4): the 2.5 million arrivals that take 134.7 MB today (measured) should take about 30 MB
in the new form (an estimate). The most a year can add, if every scheduled stop
were measured, is 50 million arrivals or about 450 MB; at today's average pace (2.5 million in 47 days) about 180 MB. The 900 MB cap
stays as a guard, shared by both histories. Scheduled slots with no arrival add at most about 25 bytes a month each: 330,000 slots (weekday, Saturday and Sunday
together) is about 8 MB a month, 100 MB a year. The builder reports the real size from the dry run, and the per-year figure from its last full week.
- A row covers one month so it stays under the 1 MB row limit. The busiest hour in the live schedule (route 166 toward New York, 7 AM) has
  2,772 slots: December's 23 weekdays, every stop measured, is 0.66 MB with the built encoder (made-up delays), and about a third are measured today. A quarter would be 2 MB.
- Writes: the live fold writes its rows twice while both tables run, and the daily pass writes about 1,560 rows on a weekday (measured on the live schedule). The daily limit is
  1,000,000 (`docs/ARRIVAL_CONFIDENCE.md` is corrected in step 2). The dry run reports the real count.
- If the cap still comes near after a year, whole old months can move to the private archive. That is a later decision, not built here.

## Moving over, with nothing lost
1. From the first deploy the live fold writes **both** tables in one transaction. The old table keeps answering every request.
2. The existing lease-controlled backfill (`ARRIVAL_BACKFILL`) replays the private archive into the new table, from Nov 8, 2026 up to past
   the first double-written batch: dry run first, then apply. Overlap is harmless, since a date counts once per slot, so there is no gap
   to lose arrivals in and no hurry between the proof and the switch. About 48 days times up to 2,880 batches is at most 138,000 reads
   and 1,150 lists, within its half-cap rule (4.5 million reads). It uses spare writes only and starts after the Dec 8 to 21 recount has ended.
   Today a new lease starts over at Nov 8; it gets an optional first day (`apply:<deadline>:<YYYY-MM-DD>`), so a second lease carries on.
3. Proof before the switch, as counts only on `/v1/collection`: slots and arrivals in both tables, slots where the new count is lower, and
   slots whose histogram differs. Every difference, in a count or in a histogram, must be explained (Christmas Eve moves to weekday) or the
   switch does not happen. Record times may differ by up to 1 second (rounding). The old table cannot show which day had which delay, so a
   second, read-only replay of the archive then checks every arrival against its own slot, date, method, scheduled second, delay and sample gap in the new table, again at
   most 138,000 reads. It applies the same rule first, so it expects the kept entry and never the other one. It must find none missing, extra or different: two days with their delays exchanged would fail here. This check keeps its own checkpoint and stops where
   the live fold stands; later arrivals are written to both tables in one transaction by the same code that was checked.
   Run apply before the check: the live fold skips batches recorded under an earlier schedule, and only the replay adds them.
   Some histograms will differ for a known reason: the old table keeps whichever arrival of a slot and date came first, the new one the
   better measured (a stop call over a GPS pass, then the earlier). The number of slots and of dates that differ shows how many.
4. The switch is one constant (`ANSWER_FROM_DAYS`), changed in its own small PR after the numbers are read. Both tables are still written
   after it, so changing it back loses nothing. (This replaces a switch the object would make by itself: that one was harder to undo.)
   Writing the old table ends in a later PR.
5. The old table stays until Jeff says it may be deleted. Both together stay far under the cap.

## Failure cases to test
- Same batch twice, and a crash between any two steps: no arrival is lost or counted twice.
- A higher-ranked method replaces an entry; a lower one never does. A malformed row answers "unavailable", never a guess.
- Same events through old and new code give the same answer for all three day types, with a planted wrong delay, and two exchanged days, shown to fail.
- A month boundary, a trip after midnight on the last day of a month, both clock changes, and a schedule change mid-week.
- A slot scheduled only on Fridays counts Fridays only in M. A holiday counts under the service that ran.
- Write budget, archive allowance and 900 MB cap reached: the checkpoint stays, health names the limit, nothing is dropped.
- One row at 1 MB: only that row's new arrivals are refused and counted, as today, and the archive still has them for a replay. It never holds
  up the other rows. To resume, a small change splits that row's month at day 16 (one more key value) and a replay of that month alone puts
  the refused arrivals in. This is not built ahead of need: 0.66 MB is the most the busiest hour can reach on the live schedule.
- Ten trips scheduled in an hour and nine measured: the tenth slot still gets its scheduled date, exactly once, also after a restart mid-pass.
- An hour with scheduled trips and no measured arrival in the whole month: its dates still count in M once the slot has an arrival in another month.
- A slot whose scheduled second changes within the month, and a stop time added under the same service name mid-month: old times and dates stay.
- Two trips in one slot on one date, and a GPS pass and a stopped-at sample of one trip, in both orders and split over two batches: the same
  entry each time, also when both arrive at the same second with different scheduled seconds or gaps.
- A batch the live fold has not reached yet: the check stops before it and does not call it missing.
- An unreadable row in either table: counted as unavailable, and the rest is still compared.
- One date without a schedule 70 days ago, and one 10 days ago: the first changes nothing, the second shortens the span.

## Steps (each its own PR)
1. Format, encoder, decoder and equality tests (`src/domain/arrivalDays.ts`, no Worker change). Built Dec 25, 2026.
2. Worker: tables, double writing, daily pass, replay with a first day. Risky: two outside reviews. Built Dec 25, 2026.
3. Worker: comparison counts, the read-only check and answers from the new table, still off (risky). Built Dec 25, 2026. Then dry run, apply, check, and the switch in its own PR.
4. App: "Measured on N of the last M scheduled days" on both places; real screenshot to Jeff. Built Dec 27, 2026: on the card, and with the source behind the dashboard range (hover and screen reader). It names the kind of day ("of the last 17 scheduled weekdays") and shows now that the switch is on. Writing the old table ends in a later PR; the table itself stays until Jeff says it may go.
G7 (holidays and storm days) then becomes a choice of dates when reading, so its separate chunk table (section 2 of
`2026-12-04-unusual-days.md`) is no longer needed. That plan is updated when G7 is built.

## Checked before building
Licenses and last changes read on GitHub, Dec 25, 2026; all are maintained.
- [Cloudflare D1](https://developers.cloudflare.com/d1/platform/limits/) (a service, no code license; on the plan Dale already has): a second
  store to keep in step with this one. The current object already has the data, budget and guards. Not used.
- [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/limits/) (same plan): keeps data for three months only. Not used.
- [hyparquet](https://github.com/hyparam/hyparquet) (MIT, changed Dec 24, 2026) or [DuckDB](https://github.com/duckdb/duckdb) (MIT, changed Dec 24, 2026)
  over Parquet files in the archive: good for analysis, too slow for a card that needs one slot in one read. Not used.
- [HdrHistogramJS](https://github.com/HdrHistogram/HdrHistogramJS) (BSD-2-Clause, changed Dec 16, 2026) and [tdigest](https://github.com/welch/tdigest)
  (MIT, changed Aug 26, 2026): smaller summaries, but they lose the date of each arrival, which is the point here. Not used.
- SQLite inside the [Durable Object](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) (public domain, run by Cloudflare):
  **used**, with its own [`json_extract`](https://www.sqlite.org/json1.html). One [`WITHOUT ROWID`](https://www.sqlite.org/withoutrowid.html) row per arrival
  is simplest and was rejected for the write count and size above. Gzip inside each row is 3 to 4 times smaller, but every card would unpack
  a whole row and SQLite could not pick one slot.
No new package, sign-up or cost.

## Not decided here
Deleting the old table, moving old months to the archive, and every server update need Jeff's yes.
