# Plan: trains and PATH in "Get me home" and "Get me to New York"

Jeff, Dec 10, 2026: "Get me the fuck home should be using trains too. I don't knwo why you ignore trains in oru development. I just haven't pestered you so much about it because I don't think they're better than the bus for me." On adding PATH: "Yes, plan them together." (D103.)

## What is already true (checked Dec 10, 2026)
- Both screens are bus only. "Get me home" (`src/domain/rescue.ts`, `src/ui/Rescue.tsx`) uses scheduled buses from the boarding stop to the home stop, with one change of bus at the same stop, and is tagged `schedule_only` (`rescue.ts:97,105`). "Get me to New York" (`src/domain/nyNow.ts`, `src/ui/NyNow.tsx`, behind `VITE_NY_NOW`) compares buses to Port Authority with drive and walk times from `/v1/road-times`.
- Trains already in Dale: the Penn guide (D48, `src/ui/PennGuide.tsx`) covers Pascack Valley trains from Anderson Street and Essex Street with a change at Secaucus, with live boards from `/v1/rail?station=` for AS, EX, TS, SE and NY (`worker/rail.ts:244`, RailData `getTrainSchedule19Rec`). No full rail timetable ships in the app; `src/data/railSample.ts` is a 12-column sample.
- NJ Transit's public rail timetable (`rail_data.zip`, saved daily by `scripts/archive-static-gtfs.mjs`) covers Dec 2, 2026 to May 30, 2027 and 17 lines. Pascack Valley and Main/Bergen County Line trains start and end at Hoboken; In the file, 64 Pascack Valley trips and 159 Main/Bergen County trips stop at Secaucus (counted across all service patterns, not per day).
- PATH: the Worker saves the Port Authority's `ridepath.json` every minute (`worker/traffic-archive.ts:34`), archive only, nothing parsed for riders. It lists all 13 stations, each direction, with the next few trains, seconds to arrival and a last-updated time. It is undocumented website data; no terms were found. No current official PATH timetable exists: the Port Authority page lists 2017 data and the newest copy found (Mobility Database) is from 2025.

## What riders get
"Get me home" (New York to New Jersey) shows a train trip next to the buses whenever one exists, ranked by arrival time at the rider's home station or stop:
1. **NJ Transit from New York Penn**, change at Secaucus to the home line (Pascack Valley or Main/Bergen County).
2. **PATH to Hoboken** (from 33rd, 23rd, 14th, 9th St or Christopher St; on Dec 10 the 33rd St board listed Hoboken and "Journal Square via Hoboken" trains), then the home line from Hoboken.
3. The existing bus options, unchanged.

"Get me to New York" does the reverse: home line to Secaucus then Penn, or to Hoboken then PATH, next to the buses to Port Authority.

Trains appear only as an option, never replacing the bus. Each leg shows its source and age (timetable, live NJ Transit board, live PATH) and "unknown" when a feed is missing. A transfer is shown with its connection time; a connection under the minimum (5 minutes at Secaucus, 8 at Hoboken including the walk from PATH; both to be checked against NJ Transit's own guidance before building) is shown as "tight" and never as a sure thing. Fares are not shown unless an official source supports them (as today).

## How it is built (five slices, smallest first)
1. **Rail timetable table.** A build script reads `rail_data.zip` and writes a compact table for the stations these trips use: New York Penn, Secaucus, Hoboken, and the stations of the Pascack Valley and Main/Bergen County lines. Shipped as a versioned file like `corridor.json`, with the feed date shown. Unit tests: a known train's times match the file; a trip that skips Secaucus is never offered as a Secaucus connection.
2. **Trip finder (pure TypeScript in `src/domain/`).** Given start (Port Authority or Penn), home station and time, return the earliest arrivals by train with at most one change, and the same for the reverse trip. Tests first: missed connection, last train of the night, weekend and holiday service dates, a train after midnight that belongs to the previous service date, the spring and fall daylight saving changes, and no train at all.
3. **Both screens with trains (schedule only).** Add the train trips to "Get me home" and the reverse trips to "Get me to New York" in the same release, as D103 approves both. A mock of both screens goes to Jeff first (new visible feature). English and Spanish, 12-hour times.
4. **Live NJ Transit boards for Hoboken and the home station.** Add HB and the rider's home station to `/v1/rail` so the train leg can show live status. Worker change: risky, deploy needs Jeff's OK.
5. **PATH live.** The Worker reads the PATH answer it already fetches each minute and serves the next trains for the five Manhattan stations and Hoboken with source and age at a new `/v1/path`; no new upstream calls. The ride time for every pair the screens offer (each of the five Manhattan stations to Hoboken, and Hoboken to each of them) is measured the same way from Dale's saved PATH arrivals (median and spread by time of day, kept separate for weekdays, nights and weekends, because PATH's routes differ by time of day; the exact patterns are checked against the Port Authority's own service page before slice 5), labeled as Dale's estimate. A pair with no measured ride time yet shows its arrival and connection as "unknown" and is not ranked against the buses. If the feed stops or changes shape, PATH shows "unknown"; it never blocks the rest of the screen. Access: the rider's app reads `/v1/path` without signing in, so it would be a public route showing train times (station, direction, minutes away, source and age; no train IDs). AGENTS.md lets public routes show totals only, with listed exceptions, and D91 covers only NJ Transit's Port Authority board, so `/v1/path` needs its own D-numbered exception from Jeff before slice 5 is built; until then PATH legs show "unknown" times and slice 5 waits. Worker change: risky, deploy needs Jeff's OK.

Walking legs (Port Authority to Penn or to a PATH station; PATH to the Hoboken platforms) use routed walking times, never straight-line distance. Which routing service gives walking times (FOSSGIS also runs a foot profile) is checked before slice 3; an outside service not already approved goes through the Control Center first.

## Benefit and cost
- Benefit: a real choice when the tunnel or the bus is bad, using data Dale already pays nothing for. How often a train beats the bus home is measured after slice 2 from the timetable alone, for every half hour of a weekday evening, and reported to Jeff before slice 3 is built.
  - Measured Dec 26, 2026 (timetables only, Monday Dec 28, every half hour from 4:00 to 11:30 PM, 16 times; the 165 against the first train with a change of at least 5 minutes; a 10-minute walk between the Port Authority and Penn, routed 0.44 mile). Three places where the bus stop and the station are close: Hackensack at Anderson Street, River Edge, Westwood.
  - Starting at the Port Authority, the train is never first: 1 to 93 minutes later than the bus, closest at 5:30 and 6:00 PM (Hackensack, 2 and 1 minutes later). Starting at Penn, it is first at 3, 2 and 4 of the 16 times (Hackensack, River Edge, Westwood).
  - So trains earn their place when the bus is late or the tunnel is jammed, or when the rider is already near Penn. Bus delays and other bus routes are not in this measurement.
- Cost in NJ Transit calls: slice 4 adds one `getTrainSchedule19Rec` call per added station per minute while the screen is open, shared through the Worker cache; RailData's daily limit is commonly 40,000 per API. The real count is measured on `/v1/collection` after deploy. PATH adds no calls.
- Storage: no new saved data; PATH answers are already saved.

## Not in this plan
- Hudson-Bergen Light Rail, ferries, other bus companies (Transitous is a separate open question to Jeff), rideshare booking, fares, and any line outside Bergen and Passaic until D99's wider area is built.

## Not checked
- NJ Transit's published minimum connection times at Secaucus and Hoboken.
- Whether `getTrainSchedule19Rec` answers for Hoboken under the same station code (HB) as the rail GTFS.
- How long each PATH ride to and from Hoboken takes by time of day (measured in slice 5).
- Jeff's OK for `/v1/path` as a public exception (asked before slice 5).
