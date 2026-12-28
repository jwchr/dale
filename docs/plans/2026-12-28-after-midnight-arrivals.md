# Arrivals after midnight, from the second feed (plan)

Status: plan only, nothing built. Follows `2026-12-25-midnight-gps.md`, which keeps the live place across midnight, and replaces its
line "The arrival history ... do not learn from these positions" for the arrival history and the earlier-buses list only.

## The gap

On most nights NJ Transit's main bus feed drops the buses already on the road at midnight. Dale works out when a bus passed each
stop from that feed, so those buses have no measured arrivals after 12 AM. The second feed (BUSDV2 `getVehicleLocations`), which
Dale already asks about every 30 seconds, still names the same bus on the same trip.

## Measured

Saved originals of three nights, 11:45 PM to 2:45 AM, replayed on a laptop with Dale's own code (normalizer, stand-in rule, arrival
rule), once with the main feed alone and once with the stand-ins added. Stop arrivals on Dale's routes:

| Midnight that began | Before midnight | 12 to 1 AM, main alone | 12 to 1 AM, with stand-ins | 1 to 2 AM, alone / with | Added in all |
|---|---|---|---|---|---|
| Dec 25 | 712 | 1,591 | 2,468 | 1,105 / 1,112 | 885 |
| Dec 27 | 676 | 1,068 | 2,481 | 1,274 / 1,333 | 1,475 |
| Dec 28 | 517 | 825 | 1,468 | 673 / 722 | 692 |

- Every arrival the main feed gives stayed exactly the same, to the millisecond (9,653 of 9,653).
- How exact the times are: the second feed was also run alone and compared with the main feed's arrivals at the same stops
  (9,066 pairs). The middle difference is 6 to 8 seconds later; 98 of 100 are between 21 seconds early and 26 seconds late. The worst
  single one was 20 minutes off. Lateness is shown in minutes, so this is close enough. The earlier-buses list already
  shows arrivals worked out from GPS as approximate.
- At most 3 added arrivals a night fell before midnight, so the daytime history hardly changes.
- The largest poll's stand-ins took 5 KB of a batch that may hold 512 KB.

## Rule

1. Which positions count is decided only by the existing `withStandIns` rule (main feed good, and silent on that trip and that bus).
   No second copy of that rule.
2. Each history batch gets one more optional field, `standIns`: trip, bus, time, place, and `via: "busdv2"`. The main feed's `records`,
   `census` and conflict lists stay exactly as they are, so everything that reads them (Stats, missing buses, miles, speeds, data checks,
   the estimate scorer) gives the same answers as today.
3. A position goes into one batch only: it must be newer than the one last saved for that bus on that trip, and newer than the main feed's
   own last saved report of them. One mark for all buses would lose a bus standing still that the main feed drops a poll later than another.
   A mark is saved in the same transaction as the batch and lasts two minutes, as long as the position could be offered again, so a poll
   that fails in between forgets nothing. The marks name buses and trips, so the public status answer leaves them out.
4. Only three readers use the field, through one shared row check: the arrival fold, the arrival replay (`arrival-backfill.ts`, so a
   recount agrees with the live fold) and the earlier-buses list. `batchSamples`, which the estimate scorer uses, still reads the main
   feed's records alone. They follow a bus by the same trip and bus tag as before, so a trip carries on across midnight. The hourly fold
   reads many batches at once and the replay one at a time, so the fold leaves out a time that goes back, as the replay already does.
5. Room: stand-ins come last. If a batch with them would pass its own limit or the journal's, they are left out and nothing else changes:
   not the main feed's evidence, its counts, the predictions or whether the poll counts as good. It is reported like every other limit stop, and
   the batch is marked `standInsOmitted` when those few bytes fit.
6. A batch without the field, or with a malformed row, reads as it does today.
7. A new schedule starts with no second-feed memory (the Worker already drops it when the feed version changes), so an old trip is never
   saved under a new schedule.

Nothing public changes shape. Private batches already hold bus numbers and places, and stay private. No new request to NJ Transit, no
new screen, setting, package or cost. `SECOND_FEED_GPS` already turns the second feed off, and this with it.

## Past nights

The originals of both feeds are saved, so the missed arrivals of earlier nights can still be worked out. That changes history already
counted, so it is a separate step with its own plan, after this one has run for a few nights.

## Steps

1. `worker/second-feed.ts`: the list of new stand-ins for a poll. `worker/history-journal.ts`: the field, the mark and the size rule.
   `worker/arrival-confidence.ts`, `worker/arrival-backfill.ts` and `src/domain/earlierBuses.ts`: read it.
2. Tests: a bus the main feed drops at midnight keeps its arrivals; a trip the main feed still reports is unchanged; the same position is
   never saved twice, also after a restart and after a failed second-feed answer; a full batch drops stand-ins and says so; a position that
   arrives out of order gives the same arrivals live and in the replay; the scorer,
   Stats and missing-bus readers give the same answer with and without the field; a replay of saved batches equals the live fold; a
   malformed row is ignored.
3. The three-night replay again with the built code. Two outside reviews (history collection and a Worker deploy), `npm run check:real`,
   then the deploy.

## Done means

- The first night after the deploy has measured arrivals after midnight on trips that began before it, checked in the private count.
- The table's gain is seen again with the built code, and no main-feed arrival changes.
- The line in `docs/HANDOFF.md` under known problems is corrected.

## Checked before building

- Dale already has the feed, the stand-in rule, the batches and the arrival rule; this joins them. The missing-bus count also reads the
  second feed (`secondPositions` in `worker/transit-trouble.ts`), but by its own rule, for trips the main feed never showed. It does not use
  `withStandIns` or the new field, and does not change.
- No library decides this; it is a rule about two NJ Transit feeds. No new dependency, account or cost.
