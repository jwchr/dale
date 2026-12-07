# Plan: more bus lines (Bergen to New York first, then four counties)

Date: 2026-12-06. Status: plan for review, nothing built.

## What Jeff asked
- Dec 6, 2026: "I thought I asked you to expand it to all the buses that in Bergen County that go to the city."
- Then: "why don't we just enable all the bus lines within Bergen, Passaic, Hudson, and Essex counties?"
- Asked "with no harm, right?", he was told the full set makes every phone's schedule download several times bigger,
  so it comes in two steps.

## Facts (NJ Transit bus GTFS of 2026-11-28, measured with scripts/gtfs-lib.mjs buildDataset, split variants, scheduled only)
| Set | Lines | Trips | Stops | Schedule JSON | Gzipped |
|---|---|---|---|---|---|
| Today (src/domain/corridor.ts) | 16 | 7,623 | 1,592 | 6.2 MB | 1.2 MB |
| Step 1: every line with a Bergen stop and a Manhattan stop | 38 | 12,119 | 2,460 | 9.1 MB | 1.8 MB |
| Step 2: every line with a stop in Bergen, Passaic, Hudson or Essex | 154 | 36,612 | 8,684 | 26 MB | 5.3 MB |

Step 1 adds 22 lines: 109 128 145 148 153 154 156 171 175 177 178 181 182 186 188 190 191 192 195 199 321 355.
Seven of them (171 175 178 181 182 186 188) end at the George Washington Bridge Bus Station, not Port Authority.

## Step 0: download the schedule only when it changes (before step 1)
Today the app downloads the whole schedule from the Worker on every open (`src/data/liveSchedule.ts`, `cache: 'no-store'`),
1.2 MB each time, though NJ Transit changes it about once a week. Jeff, Dec 6, 2026: "Can we keep a local copy and a
Cloudflare copy? And when the app boots, it checks the local copy versus the cloud copy ... Only if the cloud copy is
newer does the phone then download the new version from Cloudflare."
1. The phone keeps its saved copy (it already saves one for offline use) and opens with it at once.
2. On open it asks the Worker only for the current schedule version (a few bytes). Same version: nothing downloads.
   Newer version: the phone downloads it, checks it like today, then switches to it.
3. No signal: the saved copy is used and its age is shown, as today.
4. Tests: same version downloads nothing; newer version replaces the copy; a bad download keeps the old copy.

## Step 1: Bergen to New York (one PR, risky: it changes the schedule riders get)
1. Add the 22 lines to `CORRIDOR_LINES`. The schedule build, earlier buses and history evidence read it directly.
   Town names do not: regenerate `public/data/towns.json` with `scripts/build-town-boundaries.mjs` in the same PR
   (`tests/unit/townEntry.test.ts` checks it against the line list and its 200 KB limit).
2. GWB lines: arrivals and "Arrives first" must name the George Washington Bridge Bus Station, never Port Authority.
   Tests cover one GWB trip in English and Spanish.
3. Get me to New York only counts trips that reach a stop tagged `PABT` (`src/domain/nyNow.ts`, tag set in
   `scripts/gtfs-lib.mjs` from "PORT AUTHORITY" stop names), so it would skip the seven GWB lines. Jeff asked for
   every Bergen bus to the city, so GWB trips count too: tag the GWB Bus Station stops as a second terminal, accept
   either terminal in `nyNow.ts`, and name the station on the card. Tests cover one GWB trip in English and Spanish.
   Get me to New York itself still waits on Jeff's release OK.
4. Live GPS: no new NJ Transit request types. The live vehicle feed (getVehiclePositions) is statewide, and bus
   board reads (getBusDV) run inside the fixed budget in `worker/busdv-archive.ts`. The build confirms no request
   is added per line. NJ Transit's Data Feed Agreement needs consent above 100,000 requests a day across all its APIs,
   and its Developer Portal User Guide sets a daily limit per API, commonly 40,000, so count them apart: GTFSG2 (getVehiclePositions,
   `busBudget` in `worker/service.ts`) and BUSDV2 (getBusDV, the board archive budget plus `gateBudget`), each with
   every attempt, including failed or unclear ones and token calls, and compare their sum, with rail added, to
   100,000, and keep each one under 40,000 (D77). The Worker
   keeps each budget's Eastern-day total (`easternDay` in `worker/request-budget.ts`) but shows it nowhere, and the
   next day's first request replaces it. It also counts reserved calls, not sent ones: a BUSDV2 poll reserves a
   spare call for a vehicle retry, and when the retry does not run it gives the spare back to `hours` only
   (`worker/busdv-archive.ts`), never to `easternDay`. So the Step 1 build first makes that give-back also lower
   `easternDay` when it is the same Eastern day, with a test that a poll with no retry adds exactly the calls it
   sent. Then it adds those two numbers, today's and yesterday's, to an
   owner-key-only read (same check as `/v1/owner/history`, `private, no-store`, nothing public), deployed before the
   rollover; read yesterday's pair on at least two days before the rollover and two after. Saved bus answers (11,131
   on Dec 5 Eastern time from the hourly R2 ledgers) are only a lower bound. Also compare history writes a day, and
   check whether `quota-paused` comes back.
5. History: corridor history grows with the lines; the existing write limits stay as they are.
6. Riders get it at the next weekly rollover after merge, which needs Jeff's OK (Worker deploy rules unchanged).

## Step 2: all four counties (its own plan PR after step 1 is live)
26 MB of schedule is too much to keep on a phone. Proposed (Dec 6): the Worker answers questions such as "next buses at
this stop" for any line, and the phone keeps a saved copy of only the rider's own lines for use with no signal.
Jeff's answer, Dec 6, 2026, after a mock-up of Hackensack Bus Terminal comparing "New York only" with "Also other
trips": "Also other places". Next departures keeps New York buses on top and lists buses to other places in the four
counties below them. Design, size limits and the final mock come in that plan.

## Not changed
- No new data source, no new account, no cost. NJ Transit terms (attribution, 100,000 requests a day in all, about 40,000 per API) unchanged.
- No change to gate boards, Port Authority data or train data.

## Checks
- `npm run verify` and the schedule check (`scripts/check-schedule.mjs`) on the new set.
- 390 px English and Spanish screenshots of a GWB line and a new Port Authority line on Arrivals.
