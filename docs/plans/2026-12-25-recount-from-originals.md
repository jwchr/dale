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

No ghost-bus count has been published yet, so nothing wrong is on screen. Dec 8 rows must be rebuilt **before Jan 7, 2027**,
when they pass the index's 30-day limit.

## Design
One new reader, `worker/ghost-originals.ts`, opens raw `busdv-poll` bundles for a time range, one at a time, with its
manifest and both checksums, and hands each to a callback. It has a cursor that is saved with the work it describes, stops
at the step's deadline, and never holds two bundles in memory. A bundle is about 0.7 MB unpacked, so 20 a step.

**A. Rebuild a pruned board index** (`refillGhost`)
- When a skipped day may be retried but its rows were pruned, read that day's bundles first (day start minus
  `BOARD_LOOKBACK_MS` to its last run plus `GHOST_AFTER_MS`), parse with the existing `busDvBoardSightings`, and save
  with the existing `GhostBoardStore.save`. Same parser, same table, same primary key, so a repeat adds nothing.
- Then record the rebuilt span `[from, to, complete]` in `BoardIndexHealth`. Two gates then change, and only
  for time inside a rebuilt span:
  - `keeps` gets an end as well as a start. A pruned day passes only when the whole day window it is asked about, from the
    lookback to the last run's end, lies inside one rebuilt span. A span that covers only part of the day does not pass.
  - `coverage` answers `complete` when the whole trip window lies inside one rebuilt span whose `complete` is true. That check
    comes before the `samplingSince` and failure-list checks, which describe live saving and say nothing about a rebuilt
    day. A window partly or fully outside every span, or inside one that is not complete, gets today's answer.
- `complete` is false when a bundle is missing its manifest or fails a checksum, a board answer cannot be read, or an
  origin terminal went unanswered longer than the live rule allows. The count is then published as partial, as today.
- The usual refill then runs unchanged. The one-retry limit still applies to the count; the rebuild keeps its own cursor,
  backs off on archive errors, and gives up with a stated reason after 5 failures in a row without progress.

**B. Fill after-midnight GPS** (private ghost work only)
- After the main replay of a day and before its count is written, list the runs with no main-feed GPS in their
  -10/+30 minute window whose window touches midnight to 4 AM Eastern. If there are none, do nothing.
- Otherwise read the bundles from 2 minutes before the first such window to the end of the last, through the existing
  `createSecondFeed` with that day's pinned schedule. It already refuses unknown times, two buses on one trip, a wrong route
  and ambiguous dates. Accepted places go in as GPS for exactly those runs, marked `via: 'busdv2'`.
- The main feed always wins, a run is only ever moved from "no GPS" to a GPS bucket, and the saved count says how many runs
  used the second feed. The method version changes so an old and a new count are never mixed.

**C. Late-night arrivals in the lateness history**
- Live: the arrival fold also takes the second feed's accepted places after midnight, for trips the main feed is not
  reporting. A place's time is when Dale received it, up to about 30 seconds late, so it is a sample like any other GPS one.
- Past: the same reader fills Nov 8 to today for midnight to 4 AM only. Every cell counts a service date once, so a repeat
  adds nothing. This part ships after A and B and is skipped for a date it has already counted.

## Limits
| | Per old day | Allowed |
|---|---|---|
| Bundle reads (Class B, 2 each) | about 5,600 | Stats' 180,000 a day; 8.85 million per 32 days |
| Lists (Class A) | about 150 | Stats' 6,144 a day |
| Steps | about 140 | the ghost job's 1,024 a day |
| Database writes | about 2,000 to 4,000 new rows, once | 49,152 a day |

Nine days are about 1,300 steps, so two nights. No new NJ Transit request, no new paid service, nothing public changes until
a count passes its existing checks. A used-up allowance is reported as that allowance, by name.

## Tests that must fail on a planted mistake
- A pruned day is rebuilt from bundles and gives the same count as a day whose rows were never pruned.
- A restart after any step neither repeats a write nor skips a bundle; a missing or damaged bundle makes the day partial.
- A rebuilt span never makes a neighboring day count as kept.
- A run crossing midnight, seen only in the second feed, moves from "no GPS" to "moved"; a daytime run with no main-feed GPS
  does not; two buses on one trip number do not; the main feed's own GPS is never replaced.
- Dec 24 to 25 stays out of the counts where its trip names were wrong (`tripNamesWrong`).

## Order
1. A and B with tests, two outside reviews, then a Worker deploy with the owner's OK. 2. Watch Dec 8 to 21 fill. 3. C.

## Checked before building
- Existing pieces reused: `busDvBoardSightings`, `GhostBoardStore.save`, `createSecondFeed`, `gunzipCapped`, the archive ledger.
- `ArrivalBackfill` reads tidy batches, which never held the second feed or the boards, so it cannot do this.
- Cloudflare Workflows or Queues could run the job, but the Durable Object alarm already does, with its cursor beside the data.
