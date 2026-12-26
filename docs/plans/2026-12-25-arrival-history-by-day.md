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
**One new table**, `dale_arrival_days`: key (route, direction, hour, quarter); body JSON:
- `slots`: `schedMinute|stopId` to a string of entries, one per service date: day number in the quarter (2 characters),
  method (1 character), seconds late or early, and the seconds since the earlier sample when known. The arrival clock time is the
  scheduled time plus the delay, so it is not stored.
- `sched`: the distinct sets of scheduled dates in this row, as bitmaps, and for each slot the number of its set. Slots of the
  same trips share a set, so this stays small.
- Day type is not in the key. It is worked out from the date and that date's saved service calendar, kept once per date and
  service in a small `dale_arrival_dates` table. A wrong day type is then one row to fix, never a replay.

**Methods**: `s` NJ Transit's own stopped-at sample, `g` GPS estimate (version 1). A later method gets a new letter. One date has one
entry per slot; a replay with a newer method replaces an older letter, and the same or an older letter changes nothing, so
replays stay idempotent.

**Reading.** `answer()` reads the slot from each quarter's row, decodes it, picks the dates of the asked day type and builds the
same histogram, records and counts through the existing `bucketIndex` and `summarize` rules. The public answer keeps its shape and
gains one optional field, `scheduledDays: {measured, scheduled, from, to}`. An app that does not know the field ignores it, and an app
that gets no field shows today's text.

**M, scheduled days.** Dates of that day type on which the slot was scheduled, from the first date saved for that slot
through the last finished service date. The fold marks the dates in rows it writes anyway; one pass after a service day ends
marks the rows that had no arrival at all. A date whose schedule is not available is not counted, and the answer then leaves the field out
if it falls inside the span. A date counted in N is always in M, since an arrival only counts on a date its trip ran.
- On screen (history card and dashboard range): "Measured on 14 of the last 17 scheduled days". It never says a bus did not run:
  a day can be missing because NJ Transit sent no GPS or Dale saved none. Missing days are never put in the histogram.

**Size** (measured with a trial encoder on made-up delays: 8.3 bytes an arrival at 6 days a slot, 6.2 at 60 days, slot name
included; method and sample gap add about 3): today's history is about 30 MB. The most a year can add, if every scheduled stop
were measured, is 50 million arrivals or about 450 MB; at today's average pace (2.5 million in 47 days) about 180 MB. The 900 MB cap
stays as a guard. The builder reports the real size from the dry run, and the per-year figure from its last full week.
- A row covers one quarter so it stays under the 1 MB row limit: 800 slots times 65 weekdays times 10 bytes is about 0.5 MB.
- If the cap still comes near after a year, whole old quarters can move to the private archive. That is a later decision, not built here.

## Moving over, with nothing lost
1. New code writes the old table as today and fills the new one from the private archive through the existing lease-controlled
   backfill (`ARRIVAL_BACKFILL`), from Nov 8, 2026: dry run first, then apply. About 48 days times up to 2,880 batches is at most
   138,000 reads and 1,150 lists, within its half-cap rule. It uses spare writes only and starts after the Dec 8 to 21 recount has ended.
2. When the replay reaches the live checkpoint, one transaction moves the live fold to the new table. Before that the old table answers
   every request, so the card never shows less than today.
3. Proof before the switch, as counts only on `/v1/collection`: slots and arrivals in both tables, slots where the new count is lower, and
   slots whose histogram differs. A lower count must be explained (Christmas Eve moves to weekday) or the switch does not happen.
4. The old table stays, no longer written, until Jeff says it may be deleted. Both together stay far under the cap.

## Failure cases to test
- Same batch twice, and a crash between any two steps: no arrival is lost or counted twice.
- A better method replaces an entry; an older one never does. A malformed row answers "unavailable", never a guess.
- Same events through old and new code give the same answer for all three day types, with a planted wrong delay shown to fail.
- A quarter boundary, a trip after midnight on the last day of a quarter, both clock changes, and a schedule change mid-week.
- A slot scheduled only on Fridays counts Fridays only in M. A holiday counts under the service that ran.
- Write budget, archive allowance, 1 MB row and 900 MB cap reached: the checkpoint stays, health names the limit, nothing is dropped.
- A row with no arrival on a finished day still gets its scheduled date, exactly once.

## Steps (each its own PR)
1. Format, encoder, decoder and equality tests (`src/domain/`, no Worker change).
2. Worker: table, double path, replay, comparison counts. Risky: two outside reviews, and Jeff's yes for the server update.
3. Dry run, apply, compare, switch. Each lease is a server setting change and needs Jeff's yes.
4. App: "Measured on N of the last M scheduled days" on both places; real screenshot to Jeff.
G7 (holidays and storm days) then becomes a choice of dates when reading, so its separate chunk table (section 2 of
`2026-12-04-unusual-days.md`) is no longer needed. That plan is updated when G7 is built.

## Checked before building
- Cloudflare D1 or Analytics Engine: a second store to keep in step; the current object already has the data, budget and guards.
- Parquet or DuckDB files in the archive: good for analysis, too slow for a card that needs one slot in one read.
- Histogram libraries (HdrHistogram, t-digest): smaller summaries, but they lose the date of each arrival, which is the point here.
- SQLite's own `WITHOUT ROWID` rows per arrival: simplest, rejected for the write count and size above.
No new package, sign-up or cost.

## Not decided here
Deleting the old table, moving old quarters to the archive, and every server update need Jeff's yes.
