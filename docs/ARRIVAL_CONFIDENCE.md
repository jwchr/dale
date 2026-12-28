# How sure are we? Measured arrival patterns (#91, #101)

This is the data side of the "How sure are we?" card (mock-up `docs/design/mockups/03-follow-bus.jpg`). The card itself is a later pull request. Nothing here changes the app yet.

## What is measured

For one scheduled stop time (route, direction, stop, scheduled time of day, and type of service day), Dale counts how early or late buses really arrived on past days.

- **Arrival** means the same thing as in the ETA backtest (`docs/ETA_BACKTEST.md`): the first sample in Dale's private history where NJ Transit's own feed says the bus is `stopped_at` that stop. If the bus is still stopped at the next sample, it is the same arrival.
- **GPS estimates** also count (docs/plans/2026-12-03-gps-arrivals.md), because NJ Transit's bus feed rarely sends `stopped_at`: a GPS position at the stop counts at that position's time, and a stop between two positions at most 3 minutes apart counts at a time interpolated by distance. Answers built this way say `measurement: "stop-sample-or-gps-estimate"` and the card says the times are GPS estimates. When more than one bus reports the same trip, each bus is followed by itself: no time is ever worked out from one reading of each, and the first bus at a stop is the one that counts. NJ Transit often reports a bus under its next trip long before that trip starts, while it waits at the last stop or finishes the run before. So nothing counts from more than 3 minutes before the trip's first scheduled departure, and a position at the last stop does not count in the first half of the scheduled run.
- **How late** is that arrival time minus NJ Transit's scheduled time for that trip and stop. Only official scheduled times count. A time that Dale estimated (the printed timetable's gaps) is skipped and counted.
- **Day type** is weekday, Saturday, or Sunday-holiday. It comes from the trip's NJ Transit service calendar, not from guessing.
- **Minimum evidence** is 5 service days, the same abstain rule as the backtest. Below 5 the answer is "Building confidence" with the count so far, and no chart or record.
- **One arrival per scheduled time per service day.** Each stored cell keeps a bitmap of the service dates it already counted. Replaying the same history adds nothing.

Each answer has:

- 32 one-minute buckets: "more than 10 minutes early", then each minute from 10 early to 20 late, then "20 or more late".
- 8 five-minute buckets built from the same counts: under 10 early, six 5-minute bins from 10 early to 20 late, then 20 or more late. The mock-up's "12:00 to 12:04" style labels come from these plus the scheduled time.
- The record book: worst (latest), best (closest to on time) and earliest arrival, each with minutes, service date and clock time.
- First and last service date counted, and how many arrivals had a known "bus was not yet there" sample before them (a rough measure of how precise the arrival time is).

## What is public

`GET /v1/arrival-confidence?route=165T&stop=<stopId>&dir=<0|1>&sched=HH:MM&day=weekday|saturday|sunday`

- Exactly those five parameters, each once, then optionally `pool=hour` or `date=YYYYMMDD` (not both). `date` is a holiday or Christmas-week day of the current schedule; any other date is a 400. `sched` is the GTFS service-day time, so after-midnight trips use 24:10 and so on (00:00 to 47:59). The stop must be on that route and direction in Dale's schedule. Anything else is a 400, refused at the edge before the Durable Object is touched. URLs over 512 characters are refused.
- Read-only. It reads one SQLite row. It never polls NJ Transit and never refreshes live data.
- `200` answers are cached for 10 minutes (`public, max-age=600`). Errors are `no-store`. If the stored aggregates cannot be read the answer is `503 {"v":1,"state":"unavailable"}`, never a guess.

Ready answer (shortened: the real `oneMinute` list always has 32 entries):

```json
{
  "v": 1, "state": "ready", "samples": 23, "minimumSamples": 5,
  "query": { "route": "165T", "direction": 0, "stopId": "1", "scheduled": "07:00", "dayType": "weekday" },
  "measurement": "stop-sample-or-gps-estimate",
  "source": "NJ Transit GTFS-RT G2, measured by Dale",
  "firstServiceDate": "2026-11-09", "lastServiceDate": "2026-12-11",
  "oneMinute": [
    { "fromMinute": null, "toMinute": -10, "count": 0 },
    { "fromMinute": -10, "toMinute": -9, "count": 0 },
    { "fromMinute": 2, "toMinute": 3, "count": 6 },
    { "fromMinute": 20, "toMinute": null, "count": 1 }
  ],
  "fiveMinute": [
    { "fromMinute": null, "toMinute": -10, "count": 0 },
    { "fromMinute": -10, "toMinute": -5, "count": 0 },
    { "fromMinute": -5, "toMinute": 0, "count": 3 },
    { "fromMinute": 0, "toMinute": 5, "count": 14 },
    { "fromMinute": 5, "toMinute": 10, "count": 4 },
    { "fromMinute": 10, "toMinute": 15, "count": 1 },
    { "fromMinute": 15, "toMinute": 20, "count": 0 },
    { "fromMinute": 20, "toMinute": null, "count": 1 }
  ],
  "worst": { "minutes": 22, "delaySeconds": 1340, "serviceDate": "2026-11-26", "arrivedAt": 1795871540000 },
  "best": { "minutes": 0, "delaySeconds": 10, "serviceDate": "2026-11-17", "arrivedAt": 1794920410000 },
  "earliest": { "minutes": -3, "delaySeconds": -200, "serviceDate": "2026-12-02", "arrivedAt": 1796216200000 },
  "uncertainty": { "boundedSamples": 21, "meanWindowSeconds": 34 }
}
```

`fromMinute` is inclusive and `toMinute` exclusive; `null` means open-ended. `minutes` truncates toward zero. `source` comes from the live relay's own attribution string.

Not enough evidence yet:

```json
{ "v": 1, "state": "insufficient", "samples": 3, "minimumSamples": 5,
  "query": { "route": "165T", "direction": 0, "stopId": "1", "scheduled": "07:00", "dayType": "weekday" } }
```

Every answer from the history by day also names what it was compared with (next paragraph): `compared` is `ordinary`, or the fixed key of the day's group (`named:black-friday`, `christmas-week:weekday`; `src/domain/dayGroup.ts`). `stormDate` is today's date when a storm warning was in force today.

**Like with like (`docs/plans/2026-12-04-unusual-days.md`).** The ordinary question counts only ordinary dates without a storm or flood warning; holidays, Christmas week and storm days are in no count, no record and not in `scheduledDays`. A question with `date` counts every bus of that hour at the stop on the same named or Christmas-week days of past seasons, says how many seasons (`pastSeasons`), and needs 5 buses. A date whose weather is not known, today included until 10 PM, is left out. Nothing is deleted: the rule works when the question is read.

**Nothing here exposes what `/v1/collection` protects.** Stored cells and answers hold only counts, service dates, delay seconds and the clock time of three record arrivals. There are no vehicle IDs, coordinates, trip IDs, per-trip rows, samples, archive keys or cursors. The vehicle ID is replaced by a four-character tag when a private batch is read (`batchSamples`), only so that two buses on one trip can be told apart; the tag stays in the private saved continuation and is in no stored cell or answer. Validated coordinates are kept only in memory to place the bus along its trip for GPS estimates; the saved continuation between runs holds only a time and a position along the trip, never coordinates, and answers hold neither. Unit tests walk every output field against an allowlist and check that a synthetic vehicle ID and coordinate never appear in stored rows, answers or health. `/v1/collection` adds an `arrivalConfidence` block with counts and limits only.

**Data terms (D73).** This endpoint publishes derived aggregate statistics (counts of how late buses were), not the feed itself and not any position. The owner approved showing them on 2026-11-20, after a check against NJ Transit's Data Feed Agreement, which allows serving the data from Dale's own server. The card must not imply the counts are accurate, complete or timely, and must not imply NJ Transit endorses Dale; it names NJ Transit's GPS as the source and says the counts are past patterns, not a promise. The endpoint answers 404 until the Worker setting `ARRIVAL_CONFIDENCE` is `public`; setting it is a Worker change and keeps the risky-change review.

## How it is stored and updated

SQLite tables in the existing Durable Object:

- `dale_arrival_rows`: one row per route, direction, day type and scheduled hour (at most 4 routes x 2 x 3 x 48 = 1,152 rows). Each row holds the cells for that hour, keyed by scheduled minute and stop.
- `dale_arrival_meta`: two rows, the live fold state (checkpoint, a 30-minute "still stopped" memory and counters) and the backfill state.
- `dale_arrival_days` and `dale_arrival_dates`: the same arrivals kept by day (next section).
- `dale_weather_days`: one row of about 100 bytes a date, with the storm and flood warnings seen between 5 AM and 10 PM and which quarter hours had a readable NWS list (about 70 writes a day, from the spare budget; a new warning is written even without spare room). `CHECKED_WEATHER` in `src/domain/comparableDays.ts` holds the dates checked by hand and wins. `/v1/collection` shows `leftOutDates` and `unknownDates`; the daily real-data check reports any date not known.

**History by day.** The plan is `docs/plans/2026-12-25-arrival-history-by-day.md`. `dale_arrival_days` has one row per route, direction, scheduled hour and month. Every arrival stays separate there, with its date and how it was measured, next to the dates its stop time was scheduled. `dale_arrival_dates` has one row per service date: the day type of each service, and whether all of that date's scheduled stop times are noted. Both histories are written in the same transaction from the same arrivals. Every answer comes from the history by day since `ANSWER_FROM_DAYS` in `worker/arrival-confidence.ts` became true, after the replay of older days and the check below. The old table is still written, so changing the constant back loses nothing. Answers from the days also carry `scheduledDays` (measured on N of the last M scheduled days, from the day after the line was first saved, never across a date whose schedule is missing or incomplete).

**Noting the schedule.** Right after the fold, Dale notes the stop times scheduled today, a few lines at a time until the date is done (and yesterday's, if they were not finished). It does this at the start of the day because the next weekly schedule no longer has the days before it. A schedule change in the middle starts the date over, which adds nothing twice. A new schedule that arrives after today is finished is noted too, on top of the earlier one; yesterday keeps the schedule it ran under. If a row is full or cannot be read, the date still finishes but is marked incomplete (`incompleteDates` in the health report): it holds up nothing, never counts as a fully known schedule, and the daily real-data check reports it. At a limit, or after a failure (`noteFailures`), it tries again an hour later. A reader must leave out a date until its last scheduled stop plus 3 hours has passed and the fold is past that moment (`lastAt` in the date's row).

**Live fold.** Inside the existing collection alarm, after the poll, archive flush and hot prune, once an hour (every 5 minutes while catching up) Dale reads up to 240 new private batches from the 6-hour hot table and adds their arrivals. It runs last and never throws into collection. It writes only from spare daily write budget (`reserveSpareWrites`): every remaining 30-second poll of the day, the rollover margin and the caller's own reserve are kept first. If there is no spare budget, the database is near its guard, or the aggregates reach their cap, it waits and keeps its checkpoint, so nothing is lost while the batches are still in the hot table. If the hot table moved past the checkpoint (collection paused or a long refusal), it counts a `possibleGaps` and starts fresh from the oldest retained batch. Each batch is counted with the schedule it was saved under. After a weekly schedule switch, one fold finishes the batches from before it, using that schedule's verified copy from the private archive (`worker/schedule-copy.ts`: two reads in the shared monthly limit, not kept in memory afterwards), and the next fold goes on with the new schedule. If the archive does not answer or the read limit is reached, the checkpoint stays where it is and Dale tries again 5 minutes later; the batches stay in the hot table for 6 hours. Only batches whose schedule has no valid copy are skipped and counted (`otherSchedule`); the backfill can recover them. The first fold uses its first 15 retained minutes only to learn which buses were already stopped.

**Limits.** A row stops growing at 1 MB (new arrivals for it are refused and counted). Both histories together stop at 900 MB (D121): a change that would pass it is refused before it costs any writes when that is already known, else undone whole, and tried again later. One full or unreadable row by day never holds up the others. Nothing is added once the SQLite database reaches 1.8 GB, which keeps the collector's own 2 GB guard clear.

## Cost estimate

- **Writes.** The whole object may write 1,000,000 rows a day; the fold uses only what the collector leaves spare. Each fold touches about 10 to 20 rows of each history plus 2 state writes, so under 1,000 a day while hourly. Noting one day's schedule adds at most about 1,600 (a weekday in the live schedule is 1,555 rows in 15 parts; a Saturday 1,119, a Sunday 911).
- **Storage.** About 300 to 400 bytes per cell, plus about 46 bytes per cell per year for the service-date bitmap. With about 75,000 cells (every corridor stop time on all three day types) that was planned as about 30 MB in the first year. Measured Dec 25, 2026: 411,149 cells and 134.7 MB, growing about 3.5 MB a day, so the 900 MB cap has room until about the end of July 2027 at that pace. In the history by day, the scheduled dates alone take about 7 MB a month (measured on the live schedule); the size with arrivals is read from health during the apply.
- **R2.** The live fold makes no R2 calls. The backfill is below.
- **Requests.** The endpoint makes no NJ Transit request.

## Backfill from the private archive

`worker/arrival-backfill.ts` replays archived batches from 2026-11-08 forward through the same arrival rule and the same cells. It is manual, bounded and idempotent:

- It runs only while a plain-text Worker setting `ARRIVAL_BACKFILL` holds a lease: `dry-run:<deadline ms>`, `apply:<deadline ms>` or `check:<deadline ms>`. The deadline must be in the future and at most 48 hours away when the lease first starts. A lease never restarts after it finishes or expires. A new lease string starts over at 2026-11-08, or at its own first day: `apply:<deadline ms>:<YYYY-MM-DD>`. Then it reads from 15 minutes earlier, only to learn which buses were already at a stop.
- One step runs after each poll. Since Dec 27, 2026 the halfway wake also gives it the time the private counting leaves: whole steps only, at most four private steps a wake in all (only the last step of a lease is not counted), and never while a retry or a limit holds it back. Each step lists one day's batch keys, reads at most 200 objects, four at a time, checks each object's SHA-256 against its key, and replays it with the schedule it was recorded under. That is the current schedule or its immutable archived copy, checksum-verified. A schedule that is not already in memory is loaded only as the first object of a step, so a step loads at most one.
- One 5-second deadline covers the whole step: the listing, the batch reads and the schedule load. When it runs out mid-read, that is treated like an R2 error below.
- **R2 trouble is retried, never skipped.** A timeout or an R2 error leaves the cursor just before the unread object, and the step backs off: 1 minute, doubling to 1 hour. The lease deadline bounds the retries. Only data that is really missing, altered or invalid is counted and passed (`unreadable`, `checksumFailures`, `contextUnavailable`). `retryableFailures` counts the retries.
- A step reserves its R2 operations in the same 34-day ledger as the archive and may use at most half of each free cap. It writes only from spare daily budget and keeps 2,500 units for live folds and a rollover. Every row it writes is reserved first, including the reservation's own journal row, the R2 ledger row and its state row. A test checks this step by step in both modes.
- **Dry run** writes no history rows. It only saves its own progress, so it prints only counts: steps, list calls, objects read, batches replayed, checksum failures, unreadable objects, schedules read, samples, arrivals derived, how many would be new and how many are already counted, and skip reasons. `dayArrivals` is the same count for the history by day. "Would be new" is an upper bound: it does not remember dates across steps.
- **Apply** commits each step's rows, the aggregate state and its own cursor in one transaction. A crash can only repeat a step, and a repeated step adds nothing because each cell already holds those service dates. The tests replay a full apply and get 0 new and all "already counted".
- **Check** changes no history. It replays the archive up to where the live fold stood when the check began (`checkedTo`) and compares every arrival with its own slot in the history by day: `same`, `kept` (the table rightly holds a better measured arrival of that slot and date), `missing` or `different`. Then it compares both histories hour by hour, 8 hours a step: `histories` counts slots with the same histogram, `changed` ones, slots and dates only one side has, and slots it could not read. `totalsDiffer` lists the finished dates (`completeFrom` to `completeTo`) where the table holds more or fewer arrivals than the archive gives. Dates outside those two are not proven: a saved delay that is too early shows there only as `kept`, so check again later to cover the newest dates, and from the first day to cover all. Run it after apply. `missing`, `different`, `onlyOld`, `unavailable` and `totalsDiffer` had to be empty or explained before the switch. `changed` slots are expected where the old table kept the first arrival and the new one the better measured; `datesDiffer` and `onlyNew` can also be arrivals that only the replay recovered (`onlyNewDates` says from which dates).
- **Apply also notes each finished day's schedule** in the history by day, from every schedule its batches were recorded under on that Eastern date, as the live collector does. A date with a schedule that cannot be read is kept as incomplete. The date is noted once the next archive day is read, because archive days are UTC and an Eastern evening falls in the next one. Today and yesterday are left to the live collector. `datesNoted` and `datesWithoutSchedule` count the days.
- **Cost.** (First estimate, November 2026; the daily write limit was 75,000 then. Up to 2,880 batches a day are saved, so 48 days are at most 138,000 reads and 1,150 lists: about 700 steps, 6 hours at one step per poll.) About 13 days of archive (about 37,000 batch objects) is about 350 list calls (Class A) and about 37,000 reads (Class B), well inside half of the free caps (250,000 A and 1,000,000 B per 34 days) next to collection's own use of about 196,000 A. Writes are about 25 units per step, about 7,500 in all, so it takes about 2 to 3 days of spare budget.
- Progress shows in `/v1/collection` under `arrivalConfidence.backfill`: mode, state, day and the counts above. No keys, cursor, trips or samples.

### How to run it (operator steps, after review)

`scripts/arrival-backfill-lease.mjs` sets and clears the lease from the manual Worker workflow (`live-worker.yml`, choices `backfill-dry-run`, `backfill-apply`, `backfill-check`, `backfill-clear`; the optional `backfill_first_day` is the lease's first day). It runs only from main, changes only `ARRIVAL_BACKFILL` (every other setting is sent as inherit), and checks afterward that the code, runtime and every other setting are unchanged. Setting a lease (`backfill-dry-run`, `backfill-apply`, `backfill-check`) refuses unless collection is enabled and healthy and `EARLIER_BUSES=public`, and refuses while a lease exists. `backfill-clear` skips the collection checks on purpose, so a leftover lease can still be removed after collection stopped or failed. The script makes no NJ Transit request. A dry-run lease lasts 24 hours, an apply or check lease 46.

1. Deploy this code with the normal manual Worker run, after telling the owner. Until a lease is set, the backfill does nothing.
2. Run the workflow with `backfill-dry-run`. Changing the Worker's settings restarts the Durable Object, the same as the cadence test.
3. Watch `/v1/collection` until `arrivalConfidence.backfill.state` is `done`. Read the counts. Checksum failures, unreadable objects or unavailable schedules should be zero or explained. If `state` shows `expired` instead (the 24-hour dry-run lease ran out, for example while saves kept retrying), read the same counts and the `/v1/collection` error list to see what failed, then run `backfill-clear` and `backfill-dry-run` again; go on to step 4 only after a dry run reaches `done`.
4. Run `backfill-clear`, then `backfill-apply`, and watch until `state` is `done` or `expired`. If the 46 hours were not enough, `expired` is expected, not an error. To continue, run `backfill-clear`, then `backfill-apply` with `backfill_first_day` set to the day before the `day` health shows (that Eastern date's schedule may not be noted yet, and doing a day again adds nothing). Repeat until `done`.
5. Run `backfill-clear`, then `backfill-check`, and read `arrivalConfidence.backfill.check` when it is `done`.
6. Run `backfill-clear`. `scripts/deploy-live-worker.mjs` refuses to deploy while an unknown setting is present, so clear it before any other Worker run.

## Rollout

1. Independent review (Codex: this is a Worker data pipeline and a new public endpoint).
2. Owner decision on the data terms question above.
3. Deploy only with the next manual Worker run after telling the owner. Live folds start on their own from the hot table.
4. Backfill after review, dry run first, as above.
5. The UI card is a separate pull request.

## Known limits

- Two trips with the same route, direction, stop, scheduled minute and day type on the same date count as one.
- A timetable change that moves a trip's time starts a new cell. Old cells stay until a later cleanup.
- Day type for a calendar that lists only dates (no weekdays) uses those dates: NJ Transit holidays mean Sunday-holiday, otherwise the most common day type. Days only next to a holiday (Christmas Eve, New Year's Eve) count as their own weekday, because NJ Transit runs weekday-style service then. Before December 25, 2026 they counted as Sunday-holiday, so Christmas Eve 2026 arrivals are saved under Sunday.
- `possibleGaps` can count after a planned collection pause. It is a signal, not an error.
- An official `stopped_at` arrival can be up to one poll (30 seconds) after the bus really arrived. A GPS estimate between two positions can be off by more, up to the time between them (at most 3 minutes). `uncertainty.meanWindowSeconds` shows the typical gap.
- Only routes 163, 164, 165 and 165T are counted.

Code: `src/domain/comparableDays.ts` and `src/domain/stormDays.ts` (which dates count), `worker/weather-days.ts` (the weather rows), `src/domain/arrivalConfidence.ts` (pure math), `worker/arrival-confidence.ts` (live fold and endpoint), `worker/arrival-backfill.ts` (backfill), `src/domain/arrivalDays.ts` and `worker/arrival-days.ts` (history by day). Tests: `tests/unit/arrivalDays.test.ts`, `tests/unit/arrivalDaysCheck.test.ts`, `tests/unit/arrivalDaysWorker.test.ts`, `tests/unit/arrivalConfidence.test.ts`, `tests/unit/arrivalConfidenceWorker.test.ts`. All test data is synthetic.
