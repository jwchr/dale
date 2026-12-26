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
2. The existing bus options.

"Get me to New York" does the reverse: home line to Secaucus then Penn, next to the buses to Port Authority. Both screens offer a single folded PATH option below the list when 33rd Street and a direct train via Hoboken make a complete trip.

Train times come from the timetable or NJ Transit's live board when available. PATH departures show the Port Authority source and age when available. Dale labels the measured PATH ride times and usual gaps as estimates. The Hoboken connection allows at least 8 minutes including the walk between platforms. Fares are not shown unless an official source supports them (as today).

## How it is built (five slices, smallest first)
1. **Rail timetable table.** A build script reads `rail_data.zip` and writes a compact table for the stations these trips use: New York Penn, Secaucus, Hoboken, and the stations of the Pascack Valley and Main/Bergen County lines. Shipped as a versioned file like `corridor.json`, with the feed date shown. Unit tests: a known train's times match the file; a trip that skips Secaucus is never offered as a Secaucus connection.
2. **Trip finder (pure TypeScript in `src/domain/`).** Given start (Port Authority or Penn), home station and time, return the earliest arrivals by train with at most one change, and the same for the reverse trip. Tests first: missed connection, last train of the night, weekend and holiday service dates, a train after midnight that belongs to the previous service date, the spring and fall daylight saving changes, and no train at all.
3. **Both screens with trains (schedule only).** Add the train trips to "Get me home" and the reverse trips to "Get me to New York" in the same release, as D103 approves both. A mock of both screens goes to Jeff first (new visible feature). English and Spanish, 12-hour times.
4. **Live NJ Transit train times.** Read public train numbers and stop times from the rail GTFS-RT trip updates the Worker already gets. Serve them at `/v1/trains`, with a five-minute freshness limit. Train cards follow in a separate change. Public answer approved (D125): train numbers, times and lateness only. Worker change: risky.
5. **PATH via Hoboken.** The Worker serves validated arrivals for five Manhattan stations and Hoboken from its existing PATH poll, with source and age and no train IDs or new upstream calls. D125 approves public `/v1/path` access. The Worker restores its last good reading from the Data page checkpoint.
   - On the saved rail timetable, a Monday and a Saturday were checked every half hour at every station. Going through Hoboken never got the rider home or into the city sooner than going through Penn. At best it tied. Each screen offers PATH as one closed line below the ranked list for times when Penn or the tunnel is in trouble.
   - The Port Authority to 33rd Street PATH walk is about 15 minutes and 0.7 mile (1,057 m, 846 seconds, OpenStreetMap, Dec 26, 2026). Dale's estimate from six days of saved PATH boards, Dec 17 to 23, 2026, is 21 minutes from 33rd Street via Hoboken (medians 17.8 to 20.6 minutes). The direct train is estimated at 16 minutes using 6.3 minutes from 33rd Street to Christopher Street and 8.8 minutes from Hoboken to Christopher Street in the other direction. Hoboken to 33rd Street is estimated at 17 minutes (11.9 to 14.7 minutes to 23rd Street, rounded to 15, plus 2).
   - The usual gap is 10 minutes from 6 AM until 11 PM Eastern and 30 minutes otherwise. Use the gap if there's no usable live departure. The 8-minute Hoboken change includes the walk and is Dale's margin. Show one complete trip per screen and leave the line out when there is no trip.

The walks from Port Authority to Penn and to 33rd Street use routed walking times. The Hoboken margin includes the platform walk.

## Benefit and cost
- Benefit: a real choice when the tunnel or the bus is bad, using data Dale already pays nothing for. How often a train beats the bus home is measured after slice 2 from the timetable alone, for every half hour of a weekday evening, and reported to Jeff before slice 3 is built.
  - Measured Dec 26, 2026 (timetables only, Monday Dec 28, every half hour from 4:00 to 11:30 PM, 16 times; the 165 against the first train with a change of at least 5 minutes; a 10-minute walk between the Port Authority and Penn, routed 0.44 mile). Three places where the bus stop and the station are close: Hackensack at Anderson Street, River Edge, Westwood.
  - Starting at the Port Authority, the train is never first: 1 to 93 minutes later than the bus, closest at 5:30 and 6:00 PM (Hackensack, 2 and 1 minutes later). Starting at Penn, it is first at 3, 2 and 4 of the 16 times (Hackensack, River Edge, Westwood).
  - So trains earn their place when the bus is late or the tunnel is jammed, or when the rider is already near Penn. Bus delays and other bus routes are not in this measurement.
- Cost in NJ Transit calls: slice 4 and PATH add no calls.
- Storage: slice 4 keeps one derived row up to 60 KB from spare write budget. PATH answers are already saved.

## Not in this plan
- Hudson-Bergen Light Rail, ferries, other bus companies (Transitous is a separate open question to Jeff), rideshare booking, fares, and any line outside Bergen and Passaic until D99's wider area is built.

## Not checked
- NJ Transit's published minimum connection times at Secaucus and Hoboken.
