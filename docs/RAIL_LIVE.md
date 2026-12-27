# Live trains from NJ Transit RailData (#80)

Owner decision 2026-11-16: NJ Transit's live rail feed first; printed timetables only as the labeled backup.

## Source
- Production host `https://raildata.njtransit.com`, method `getTrainSchedule19Rec` (next departures at one station). Field names and types come from the production schema `https://raildata.njtransit.com/swagger/RailData/swagger.json` (fetched 2026-11-18): the scalar fields Dale reads are nullable strings; `ITEMS`, `STATIONMSGS`, `CAPACITY` and `STOPS` are nullable arrays.
- The schema does not state the time layout or zone. Dale reads `DD-Mon-YYYY hh:mm:ss AM/PM` in New York time, the layout the open-source `jtarrio/raildata` Go client (Apache-2.0, v0.0.8) parses. A row whose time does not match, or names a clock time skipped in spring or repeated in fall, is dropped and counted (`skippedRows`), never guessed. The first real answers confirm or refute this; until then it is unverified.
- The same client's samples show the response's `STATIONNAME` is a short form (New York Penn Station answers "New York"). Dale matches only `STATION_2CHAR`. This is the likely reason four stations failed the Nov 17 check, which required the full name; the Nov 18 check names the failed test.

## Stations
Anderson Street (AS) and Essex Street (EX) with line PV, Secaucus Lower Level (TS) with PV, Secaucus Upper Level (SE) and New York Penn (NY) with no line filter. The two Secaucus levels are separate stations and are never merged.

## Limits
- At most one agency request per station per minute, shared by every rider (cached in the one Durable Object): five stations stay under 7,200 a day, below NJ Transit's 40,000.
- Rows sent but none readable are `unavailable` (`unexpected-schema`), never shown as "no departures". A 401 or 403 clears the token without reading the body.
- A failed answer is also kept for the minute, so a broken feed is never hammered. A refused token costs that station its minute: one schedule request, the token dropped, no immediate retry.
- A rate limit (HTTP 429 or NJ Transit's "Daily usage limit" message) pauses every station for 15 minutes, saved in storage so a restart keeps the pause. The token is kept, so the pause never spends the daily token allowance.
- The per-station minute lives in the object's memory. A restart (for example a deployment) can allow one extra request per station; persisting every attempt would cost a storage write per station per minute on the Free plan, so it is not done.
- Token requests: NJ Transit allows 10 a day and recommends one. The Worker reuses one token for up to 23 hours and requests at most 3 a day, at least an hour apart. Each request is counted in storage before it is sent. The manual rail check (`docs/RAIL_API_CHECK.md`) uses the same account, so it keeps room for its own.
- Station-board bodies, messages, headers and tokens stay inside `rail.ts`; failures are reported by fixed codes only. D75 separately permits optional private statewide rail GTFS-RT originals, with their own token and no background RailData calls, as described in `docs/HISTORY_COLLECTION.md`; token and API-error bodies are excluded. An `Invalid token.` body counts as a refused token whatever its HTTP status.
- Each answer is `state: "ok"` with `receivedAt` (Dale's receipt time), or `state: "unavailable"` with a fixed `reason` and `receivedAt: null`.

## What a rider sees
- Only what NJ Transit sends: train number, line, destination, scheduled time, track only when NJ Transit names one, NJ Transit's own status words, its delay in seconds and when it last changed the row. GPS, colors and messages are dropped.
- NJ Transit's passenger count (`CAPACITY`) is kept only as percent full, for the train and for each car front to back, with NJ Transit's own count time. It is shown only when the count names the same train, up to 15 minutes old. Car boxes need every car numbered from 1 up in order, with car counts that add up to the train's. Car numbers, vehicle numbers, head counts and coordinates never leave the Worker.
- NJ Transit's row times are local clock strings with no stated freshness, so the Train screen (next pull request) shows the age of each answer that has a receipt time and says when live trains are unavailable.
- A board NJ Transit has replaced with a fullscreen station message (`STATIONMSGS` entry with `MSG_TYPE` "fullscreen" and empty `ITEMS`, per RailData V2.1 section 7 as quoted in review) is `unavailable` with reason `service-message`, not an empty board. Dale never shows agency message text.
- Secaucus Lower Level (TS) tracks 1 to 4 are shown as signed for riders (G, F, H, E), per RailData V2.1 Appendix II as quoted in review and the `jtarrio/raildata` SpecialTracks table. No other station is translated. No connection is ever guaranteed.
- Not live until the Worker is deployed (owner told first).

## Live times by train number

- `GET /v1/trains` takes no query. It reuses the Worker’s existing rail GTFS-RT trip update poll and makes zero extra NJ Transit requests. The private raw archive is unchanged. One derived row can be saved per poll from spare write budget.
- The answer gives NJ Transit as the source, the feed and receipt times in Unix milliseconds, and trains keyed by their public timetable number and agency service date. It also marks cancelled trains and skipped stops (D126), and holds nothing else about a train: no track or line name. Stop times are signed seconds from the feed time. A missing time or delay is null. A cancelled train is `x: true` with no stops. A skipped stop has null time and delay and `true` as a fourth value. NJ Transit also marks stops it has not worked out yet as skipped, with no time (seen in saved answers from Dec 23 and 24, 2026), so a stop counts as skipped only when NJ Transit still gives its time. A train NJ Transit removed (`DELETED`) is left out, never called cancelled. NJ Transit sometimes brings a cancelled train back; the next reading then clears the mark. A delay of exactly 99 minutes is NJ Transit's filler at some last stops, so that stop's time and delay are null.
- After five minutes from the feed time or receipt, whichever is earlier, the answer is `unavailable` with an empty list. Live answers may be cached for 15 seconds. The app also checks the age when reading a cached answer. Cancelled trains come first, so the size limits never drop them. `omitted` counts train entries excluded by validation, removal, duplicates or size limits. An app copy from before Dec 27, 2026 rejects an answer with these marks and shows timetable times until it updates.
- To check after deployment, request `/v1/trains` with no query. Inspect `state`, `feedAt`, `receivedAt` and `omitted`. A request with a query should return 400. When the feed is old or missing, check for an empty list and `cache-control: no-store`. Train cards can load the shared subscriber with `import('../data/liveTrains')` when they need it.

## Live PATH times

- `GET /v1/path` takes no query. Port Authority PATH arrivals for 33rd, 23rd, 14th, 9th, Christopher Street and Hoboken come from the existing one-minute archive poll. The archive keeps the original answer unchanged. The last good reading shares the existing `/v1/latest` PATH checkpoint. An otherwise unnecessary checkpoint write uses the spare budget or the Worker serves the newer copy from memory.
- Each row gives its station, direction, terminus, whether the exact head sign says it goes via Hoboken, and the row's update and expected arrival times in Unix seconds. The answer gives the receipt time in Unix milliseconds. It holds at most 60 rows and 8,000 bytes, and `omitted` counts unusable or truncated rows (D125).
- After five minutes from receipt or from PATH's newest row, whichever is earlier, or before a good reading, the answer is `unavailable` with an empty list and `no-store`. Live answers can be cached for 15 seconds. The app loader checks the age again and filters arrivals that have already passed. Load it with `import('../data/livePath')` when a screen needs PATH times.
