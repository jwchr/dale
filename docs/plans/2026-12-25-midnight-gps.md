# Keep a bus's GPS after midnight (plan)

Status: built on branch `midnight-gps`, not deployed. Jeff, Dec 25, 2026, 12:16 AM: "Why does the app say NJ Transit GPS unavailable when I
logged onto the bus? You said you have GPS." The bus was on the road; NJ Transit's main feed had stopped listing it.

## What happens

Dale reads bus positions for its bus screens and Bus Lock from the GTFS-Realtime feed (`getVehiclePositions`). On many
nights that feed drops most buses at midnight Eastern. Measured in the private raw archive:

| Midnight that began | Buses before | Buses after | Dropped |
|---|---|---|---|
| Dec 19 | 280 | 61 | 78% |
| Dec 20 | 275 | 66 | 76% |
| Dec 22, Dec 23 | no drop | | |
| Dec 24 | 286 | 173 | 40% |
| Dec 25 | 266 | 75 | 72% |

New trips after midnight still appear. Trips already under way do not come back.

## What NJ Transit still sends

The Worker already polls BUSDV2 `getVehicleLocations` about every 30 seconds for Stats and the live map. Each row has
the bus number and `VehicleInternalTripNumber`. Compared with the main feed, bus by bus, around two midnights:

- The trip number equals the main feed's trip ID in every comparison but one: Dec 25, 0 different in the seven answers
  compared; Dec 20, 1,418 same and 1 different. The one can be a bus changing trips between two polls (not checked).
- Of the buses the main feed dropped, BUSDV2 still listed 184 of 192 (Dec 25) and 205 of 210 (Dec 20) on the same trip
  a minute later.
- Rows carry no time of their own. In 39 polls on Dec 25, 14% of rows had not moved for more than two minutes.
- `VehicleScheduledDeparture` jumps by a day at midnight for a trip under way, so it must not be used for the date.

So this needs no guess about which trip a bus is on, and no extra NJ Transit request.

## Rule

A BUSDV2 row becomes a bus position for a trip only when all of these hold:

1. The main feed's own answer is good (`ok`), and under two minutes old it has neither a position for that trip instance
   nor any report of that bus, on any trip. The main feed always wins; the two are never mixed for one trip or bus.
2. The row's trip number is a trip in Dale's current schedule, and its `VehicleRoute` is that trip's route number, with
   or without the trailing letter. (BUSDV2 says 163 for a 163T trip: 456 of 3,748 corridor rows on Dec 25 differ only
   that way, and no row differs otherwise.)
3. The service date resolves with the existing `resolveOmittedDate`: exactly one active date fits, or the row is not used.
4. The bus number is valid, the coordinates are valid, and no other row in the same answer puts another bus on that
   trip or this bus on another trip. Repeated identical rows count once.
5. **Age.** The time is when Dale first received these coordinates for this bus, never the poll time. A bus that has not
   moved therefore ages and goes stale after two minutes, as now. A new place counts only when the answer before it came
   at most 90 seconds earlier; after a longer gap or a Worker restart, memory starts over and rows wait until the bus
   moves. A bus missing from one answer is forgotten.

The position keeps a source mark (`busdv2`). The bus page's source line says the position is from NJ Transit's second
bus feed and that its age is when Dale received it. No new screen or setting.

## What does not change

- Bus Lock: `src/domain/lock.ts` is not touched. Another bus on the trip still asks the rider.
- Predictions and cancellations come only from trip updates.
- The arrival history, Stats and private archive do not learn from these positions: their times are less exact.
- `/v1/fleet` and the live map stay as they are.

## Steps

1. Pure rule in `worker/second-feed.ts` with unit tests for each rule, plus a replay of saved
   answers run locally. No recorded answer goes into the repository.
2. Worker: keep the first-received time for corridor rows and add the positions to `/v1/live`, `/v1/departures` and
   `/v1/buses`. Ride alerts read the same answer as `/v1/live`, so they get the positions too. Older app copies must still accept the answers. Live-feed change: two outside reviews, and Jeff's yes
   before the deploy.
3. App: the source line. Real screenshots go to Jeff.

The Worker variable `SECOND_FEED_GPS` turns it off without a code change.

## Done means

- On a replay of Dec 25, the buses still in BUSDV2 on the same trip keep a position across midnight, and none is put on
  a trip the row does not name.
- With the main feed healthy, every answer is the same as today.
- After the deploy, a real midnight drop is watched and the result written in `docs/HANDOFF.md`.

## Measured for the age rule

39 second-feed answers, Dec 25 from 11:55 PM to 12:15 AM, against the main feed's own GPS times (before midnight):

- A new place arrives 6 seconds after the main feed's GPS time for the same place (median; 9 at the 90th percentile, 24
  at the 99th). So "first received" is close to the real age.
- Buses that had not moved for over two minutes while the main feed still reported them: 49 of 49 were really standing
  still.
- One bus stopped reporting in the main feed before midnight; its row stayed in the second feed, unmoved, for at least
  five more minutes. Counting an unmoved row as fresh would have shown that old place as current.
- After midnight the age rule keeps 122 to 178 of the buses only the second feed has, and leaves out 3 to 5.
- Before midnight no bus was in the second feed without having been in the main feed.

So an unmoved bus ages, and rule 1 does not need to wait for the main feed to have listed the bus first.

The built rule was then replayed on saved answers around four midnights. Buses on Dale's routes:

| Midnight that began | Main feed, just before | Main feed, 1 minute after | Added by the rule | Added before midnight |
|---|---|---|---|---|
| Dec 19 | 63 | 16 | 43 | 0 |
| Dec 20 | 66 | 16 | 45 | 0 |
| Dec 24 | 69 | 25 | 38 | 0 |
| Dec 25 | 57 | 26 | 30 | 0 |

Where both feeds had a bus, the trip was the same 1,745 times and different once (Dec 25: the bus had just changed
trips, and the main feed wins there). Dec 19 and 20 were replayed with the current schedule and its start date moved
back, because the schedule of that week was not kept on the laptop; every sampled trip number was found in it.

## Checked before building

- Dale already reads, saves and parses this feed (`worker/busdv-archive.ts`, `worker/stats-tally.ts`); both are reused.
- No library decides this; it is a rule about two NJ Transit feeds. No new dependency, request, account or cost.
