# Plan: recount past days from the saved originals (Dec 25, 2026)

Owner's words, Dec 25, 2026: "since like you've discovered this second feed, does that change any like historical data
where we think a bus isn't there but it really is? ... Does that need to be recalculated? ... So yes, fix it." D84 also applies ("save all the data").

## What is wrong now
1. **Dec 8 to 16 have no ghost-bus count.** One unfinished day (Dec 7) held the only slot, and the short index of
   terminal-board rows (`dale_ghost_board`) was pruned after 9 days until Worker 971b578d. No original answer is lost:
   the raw `busdv-poll` bundles for Dec 8, 12 and 16 were opened on Dec 25 (2,801, 2,786 and 2,812 bundles a UTC day,
   longest gap 90 seconds, each opened bundle readable, board answers inside).
2. **After midnight the main feed drops buses**, so a run that starts late or crosses midnight can be counted as "no GPS"
   although NJ Transit's second feed (`getVehicleLocations`, in the same bundles) shows it moving. On the tracked lines
   that is at most 25 of 856 weekday runs, 32 of 473 Saturday runs and 16 of 334 Sunday runs.
3. **"How late this bus usually is"** learns nothing from those same after-midnight arrivals.

No ghost-bus count has been published yet, so nothing wrong is on screen. The rebuild of Dec 8 must **start by Jan 5, 2027**:
its rows pass the index's 30-day limit on Jan 7, and a rebuild never starts with less than a day to spare.

## Design
One new reader, `worker/ghost-originals.ts`, opens raw `busdv-poll` bundles for a list of time ranges, one at a time, with its
manifest and both checksums, and hands each to a callback. It has a cursor that is saved with the work it describes, checks
the step's deadline before each bundle, and never holds two bundles in memory. A bundle is about 0.7 MB unpacked, so at most
20 a step.

**A. Rebuild a pruned board index** (`refillGhost`)
- When a skipped day may be retried but its rows were pruned, load that day's pinned schedule and its neighbors first
  (`seedGhost`), then read the bundles from `BOARD_LOOKBACK_MS` before the earliest trip to `GHOST_AFTER_MS` after the last one,
  **counting the neighboring days' trips within 40 minutes**, because `coverage` and the bus matching use those too. Parse with
  the existing `busDvBoardSightings` and save with the existing `GhostBoardStore.save`. Same parser, same table, same primary
  key, so a repeat adds nothing.
- `GhostBoardStore.save` answers with a plain yes or no today. It will answer `saved`, `wait` (allowance or space) or `too-many` (a
  bundle over the 512-row cap). `wait` leaves the cursor where it is; `too-many` makes the span incomplete and moves on. Live saving
  treats both as the failure it is now.
- **An old day has its own slot.** Its record, cursor and working data live in `ghostOld` with their own scratch rows, never in
  `ghostPending`, which stays for the newest days only. Nothing on the newest day's path reads `ghostOld`, so a waiting old day can
  never skip, hold back or replace a new one. One old day at a time, and it steps only when no newer day has work to do. If both do not
  fit in scratch, only the old day's replay data is dropped. Its record keeps the rebuild cursor and span (the rebuilt rows are in the
  board table, not in scratch) and its one retry, so it repeats only the replay, about 360 steps with the second feed, which fits in
  the 524 left in any one UTC day. The status page says when that happens.
- The rebuilt span `{from, to, complete}` and the cursor are saved in that old-day record in the same transaction as the work,
  and go away with it. Nothing is added to `BoardIndexHealth`, which rides in a different save,
  so a restart can never keep the day's one retry as used and lose its span.
- `coverage` takes that span for this day only. It answers `complete` when the whole window it checks lies inside the span, the
  span is `complete`, and its start is still inside `BOARD_KEEP_MS`. That check comes before the `samplingSince` and
  failure-list checks, which describe live saving. Any other window gets today's answer.
- A rebuild never starts when the span's start is older than `BOARD_KEEP_MS` less one day, since `save` and `prune` drop such
  rows; the day is then skipped with that reason.
- `complete` is false when a bundle is missing its manifest or fails a checksum, a board answer cannot be read, or an
  origin terminal went unanswered longer than the live rule allows. The count is then published as partial, as today.
- The usual replay and count then run on that old-day record. The one-retry limit still applies to the count. Archive errors wait 1, 2, 4, 8 and 16
  minutes, and the fifth in a row without progress gives the day up with a stated reason. A used-up allowance or full space only
  waits; it never counts toward the five.

**B. Fill after-midnight GPS** (private ghost work only)
- After the main replay of a day and before its count is written, list the runs with no main-feed GPS in their
  -10/+30 minute window whose window touches midnight to 4 AM Eastern. If there are none, do nothing.
- Otherwise turn those windows, each starting 2 minutes early, into **separate merged ranges** (gaps of 5 minutes or less are
  joined). A service day has early runs at both ends, so one long range would read the whole daytime for nothing.
- Read each range through the existing `createSecondFeed` with that day's pinned schedule. It already refuses unknown times, two
  buses on one trip, a wrong route and ambiguous dates. Its state (`SecondFeedState`) is saved in the cursor between steps, because
  it needs the answer before to say when a bus moved.
- **The main feed always wins, for the trip and for the bus**, as `withStandIns` does live. The same ranges of tidy batches are
  read beside the bundles, and a second-feed place is refused when the main feed reported that bus or that trip within
  `LIVE_MAX_AGE_MS`, with a place or without one. A bus still running trip A can therefore never mark trip B as moved.
- Accepted places go in as GPS for exactly those runs, marked `via: 'busdv2'`. A run is only ever moved from "no GPS" to a GPS
  bucket, and the saved count says how many runs used the second feed.
- **Versions.** The public Stats `METHOD_VERSION` stays as it is: changing it would replay every public day and drop the list of
  skipped days. The private count gets its own: new files at `rollups/v2/<date>.json`, the v1 files stay untouched, and
  `GHOST_MISS_RULE` goes up so the run history starts again from v2 counts only. Days already counted under v1 are counted again
  under v2 while their originals and board rows allow, oldest first, after the skipped days. A date is read from v2, else from v1
  and then labeled as counted before the second feed. `readGhostRollup` says which version it read, and `readOwnerRoutes` adds
  only v2 counts to the run history; a date with only a v1 count is listed as not covered. Until every date in reach has a v2 count, that
  request reserves two Class B reads a date, since it may open both files.
- **The first v2 count starts the history over**, whatever its date: the check for the older rule comes before the date check in
  `archiveGhost`, which today only looks at the rule for a newer date.
- **Run history in date order.** Today a count joins the run history only when its date is after `checkpoint.through`, so a rebuilt
  Dec 8 saved after Dec 24 would never join it. When a v2 count older than `through` is saved, the history is built again from the
  saved v2 counts, oldest date first, one count a step, in its own scratch row with its own cursor. The history in use stays as it
  is until the new one has reached the newest saved v2 count, then one transaction swaps it in, so newer v2 counts are never lost
  or missing in between. A count saved during the rebuild is simply read at its place, or starts the rebuild again when its date was
  already passed. The history takes its stop names from the day's working data, so the v2 file saves those names too. A rebuild
  reads one small file per v2 day (under 60 reads), and a date with no v2 count stays listed as a hole.

**C. Late-night arrivals in the lateness history**
- Live: the arrival fold also takes the second feed's accepted places after midnight, for trips the main feed is not
  reporting. A place's time is when Dale received it, up to about 30 seconds late, so it is a sample like any other GPS one.
- Past: the same reader fills Nov 8 to today for 11:58 PM to 4 AM only (the 2 early minutes give the second feed its first
  answer), with **each date's own archived schedule**, since trip numbers change with every schedule file; a date whose schedule
  cannot be read is skipped with that reason. `tripNamesWrong` dates are already refused by the arrival fold
  (`src/domain/arrivalConfidence.ts`), and a test covers it here. Every cell counts a service date once, so a repeat adds
  nothing. This part ships after A and B and is skipped for a date it has already counted.

## Limits
| Per old day | Board rebuild (A) | Normal ghost replay | Second feed (B) | Total | Allowed a day |
|---|---|---|---|---|---|
| Ghost steps | about 140 | about 335 | about 25 | about 500 | 6,144 (2,048 until Dec 27) |
| Class B reads | about 5,600 | about 23,000 | about 1,000 | about 30,000 (live: nearer 40,000) | 360,000 (240,000 until Dec 27) |
| Class A lists | about 150 | about 670 | about 30 | about 850 (live: nearer 1,400) | 16,384 (8,192 until Dec 27) |
| Database writes | about 2,000 to 4,000 new rows, once | about 3,400 | under 100 | under 8,000 | 98,304 (49,152 until Dec 27) |

These are estimates from the measured live step (about 10 writes, 2 Class A and 69 Class B); the first rebuilt day replaces them.
**One rule protects the newest day, in every allowance.** An old-day step runs only when what is left after it still covers the
newest day's share, until that day is counted: 500 ghost steps, 5,500 writes, 1,000 Class A lists and 35,000 Class B reads, which is
about one and a half normal ghost replays. There is no separate start rule: this replaces the "half of each allowance is left" check
in `refillGhost`. Otherwise the old day waits in its slot, keeps its place and goes on after the next reset. A newest day that needs even
more than its share is not lost: it stays in its own slot and finishes after the reset, as today. With 1,024
steps that left an old day 524 to 1,024 a UTC day against the 500 or so it needs, so Dec 8 to 21 would have taken about nine days
to two weeks. The first live day (Dec 26) showed that about 77 steps an hour get a turn, so the ceiling became 2,048 and the clock
was the brake: about three old days per UTC day, oldest first. On Dec 27 an old day began to take several steps per wake while it moves
(`HISTORY_STEPS_PER_WAKE`), batches are read four at a time, and a page holds 5 MB instead of 2, so a day should need about half the steps;
the ceilings rose to match. The new pace is an estimate until it is measured live. Every one starts before its own 30-day limit if this is live by Jan 1. All reservations go through the Stats job's
own `reserve`, which stops 300,000 Class A and 1,000,000 Class B before raw saving does, so live saving always comes first. No new NJ Transit
request, no new paid service, nothing public changes until a count passes its existing checks. A used-up allowance is reported
as that allowance, by name.

## Tests that must fail on a planted mistake
- A pruned day is rebuilt from bundles and gives the same count as a day whose rows were never pruned.
- A restart after any step neither repeats a write nor skips a bundle; a missing or damaged bundle makes the day partial.
- A rebuilt span never makes a neighboring day count as kept, and never answers `complete` once its start passes 30 days.
- A day whose first trip is minutes after midnight, with a neighbor trip 35 minutes earlier, is rebuilt as `complete`, and the
  neighbor's bus is not credited to this day's trip.
- A restart right after the rebuild finishes still knows the span.
- An old day never takes a step that leaves too few steps, writes, Class A lists or Class B reads for the newest day: one test for
  each allowance, and the newest day is counted in all four.
- With an old day waiting half done, two newer days come due: both are counted, neither is skipped, and the old day then goes on from its
  cursor. When scratch is too small for both,
  the old day keeps its cursor and span and repeats only the replay.
- A bundle over the row cap makes the day partial and moves on; a spent write allowance keeps the cursor and loses no row.
- With a v1 history through Dec 24, a v2 count of Dec 8 starts the history over, and an owner request never adds a v1 count to it.
- Dec 24 is counted first and Dec 8 rebuilt after it: the run history then holds both, in date order, with the right stop names. A
  restart in the middle of that history rebuild keeps the old history in use and loses no count.
- A run crossing midnight, seen only in the second feed, moves from "no GPS" to "moved"; a daytime run with no main-feed GPS
  does not; two buses on one trip number do not; the main feed's own GPS is never replaced. A bus the main feed reports on
  another trip does not move this one. A movement on the first bundle of a step still counts.
- Early runs at both ends of a service day read two short ranges, not the day between them.
- A v1 count is never returned as a v2 count, and the public Stats days and the skipped-day list survive the update.
- Dec 24 to 25 stays out of the counts where its trip names were wrong (`tripNamesWrong`).

## Order
1. A and B with tests, two outside reviews, then a Worker deploy with the owner's OK. 2. Watch Dec 8 to 21 fill. 3. C.

## Checked before building
- Existing pieces reused: `busDvBoardSightings`, `GhostBoardStore.save`, `createSecondFeed`, `gunzipCapped`, the archive ledger.
- `ArrivalBackfill` reads tidy batches, which never held the second feed or the boards, so it cannot do this.
- Cloudflare Workflows or Queues could run the job, but the Durable Object alarm already does, with its cursor beside the data.
