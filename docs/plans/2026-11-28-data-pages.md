# Plan: Departure board page and Data collected page (owner only)

Owner request, Nov 28, 2026: "Can you create a page on Dale that shows me that departure screen? And then can you also include like the name of the feed or something, the frequency we save it, the data that it collects per hour, per day, total? And then can you create another page and show me stats on all the data that we're collecting? ... number 166 is running right now, high today, low today, first seen, last seen, active buses with missing GPS. And if you're doing the other routes too, the 165, the 164, 163 ... Give me like a toggle button to switch between the routes. Can you develop a plan for this more robust than what I'm describing".
Earlier the same day: "every day use the boards to check all the buses to see if there are, in fact, ghost buses running and collect stats on that ... if a bus is consistently not there, then maybe we have a problem." Wording (owner): "No GPS detected", not "no sign it ran".

## What exists today (checked Nov 28)
- The Worker saves every NJ Transit answer to the private R2 bucket `dale-history` (`worker/raw-archive.ts`), with hourly ledgers `raw/v1/<date>/ledgers/<HH>.json` holding per-feed counts and bytes.
- Departure boards: feed `busdv-poll`, one bundle every 30 seconds, each bundle holding one stop's board. The Worker rotates through about 29 stops, so one stop (for example Port Authority) is refreshed about every 15 minutes (8 PABT boards seen 1:30 to 3:20 AM Nov 28).
- Bus GPS: `getVehiclePositions` every 15 seconds (D87). The board's bus number matches the GPS vehicle number (checked Nov 28).
- Public `/v1/collection` shows counts only. `/v1/owner/history` needs the owner key (`OWNER_HISTORY_SECRET`, Authorization header). Whether that secret is set in production: not checked.
- The app's bus schedule data covers 163, 164, 165, 165T only (`scripts/build-gtfs.mjs` line 20). Route 166 is missing.
- A local daily check (outside the repo) already compares the board with GPS for the early-morning window and writes a note. It proves the method; this plan moves it into the Worker so the app can show it.

## One daily job, not two (overlap with #298)
The Transit Trouble Tracker plan (#298, `docs/plans` on that PR, waiting on Neon h and the owner's card OK) already defines a daily corridor job for 163, 164, 165 and 165T: buses seen running, most at once, late buses, running totals, from the private journal census. This plan does not add a second job or second definitions:
- "High today", "first seen", "last seen" and the running totals reuse #298's definitions and its daily job, extended to route 166 (its evidence filter is corridor-only today, `worker/history-evidence.ts`).
- This plan adds only what #298 lacks: the live board view, the per-feed save numbers, "running now" and the intraday low, No GPS detected against the board and schedule, and the 3-of-7 "often missing" flag.
- #298's public card shows no identifiers; these owner pages are the detailed private view of the same numbers.
Build #298's daily job first (or together), then this plan's additions on top.

## Who can see it
Both pages are owner only. The archive is private (D60, D84), and these pages read from it, so nothing here goes on a public no-key URL. The phone asks once for the owner key on a hidden "Owner data" entry, keeps it on that phone only, and sends it as the Authorization header. Without the key the pages do not appear. (New entry point: needs the owner's design OK, see Design check.)

## Page 1: Departure board
- Stop picker: Port Authority first, then the other saved stops in the order the owner uses them; remembers the last pick.
- The board as NJ Transit sent it: route, destination, scheduled time, status, gate, remarks. Exact NJ Transit wording, translated labels only. 12-hour times.
- Big "as of" line: "Saved 7 minutes ago (Dale saves this stop about every 15 minutes)." How often NJ Transit itself updates the board is not known and is not claimed (Codex, Nov 30). Older than 30 minutes shows a warning color. No board saved today shows "No board saved yet today", never an empty table.
- Feed card under the board:
  - Feed name: "NJ Transit bus departure boards (BUSDV2)".
  - How often we save: "Every 30 seconds, one stop at a time; each stop about every 15 minutes."
  - Saved: this hour, today, yesterday, all time (count and size), from the ledgers and the running total below.
  - Last saved and any failures today.
- Attribution line: data from NJ Transit, with latency disclosure (NJ Transit terms).

## Page 2: Data collected
Top: every feed in one list, one row each, tap to open details.
- Name in plain words (for example "Bus GPS positions"), source agency, how often we save, last saved (age), today, yesterday, all-time count and size, failures today. Daily-once feeds show "once a day" instead of an hourly rate.
- Totals line: all feeds, all time, and R2 storage used against the approved 500 GB storage guard (D86, `worker/history-archive.ts`), with the free 10 GB allowance shown separately so it is not mistaken for the ceiling (Greptile, Nov 30). From the Worker's own counters.

Route section with a toggle: 166, 165, 164, 163 (165T inside 165, shown separately in the details).
- Running right now: buses on this route with a GPS fix in the last 2 minutes.
- High today and low today, with the time each happened. Low counts only the hours when the schedule has trips running, so the overnight gap does not make every low "0".
- First seen and last seen today (first and last GPS fix of any bus on the route).
- Active buses with No GPS detected: trips the schedule or the board says should be running now with no GPS fix for that bus. Each shows trip time, destination and how long since it was due. Uses the words "No GPS detected" or "not reporting", never "cancelled" unless NJ Transit says so.
- Scheduled vs ran, last 7 days: per day, trips scheduled, trips with GPS movement, trips with GPS that never left the terminal, trips listed on the board with No GPS detected, trips with neither.
- Often missing: a recurring trip (same route, direction, first stop, last stop, scheduled time and day type, so two 8:10 departures on the same route in opposite directions are never merged; Codex, Nov 30) with No GPS detected on 3 or more of its last 7 runs gets a flag and a short list of the dates. This is the "consistently not there" alarm.
- Each number says where it came from (board, GPS or schedule) and how old it is.

## Data work (Worker)
1. Add route 166 to the schedule build (`scripts/build-gtfs.mjs` default routes) and to the deploy build (`scripts/prepare-live-worker.mjs`, its `routeShortNames` list and the matching corridor check), so the deployed collector has 166 trips too (Greptile, Nov 30). Check the data file size stays reasonable.
2. Per-route GPS counter (only "running now" and the intraday low; high, first and last seen come from #298): on each saved GPS poll, count distinct vehicles per route (163, 164, 165, 165T, 166) and keep a 5-minute series for today plus first/last seen, in the Durable Object's existing SQL storage. Small: about 288 rows a day per route.
3. Nightly rollup, as a step of the #298 daily job (not a new cron): for each scheduled trip of the 5 routes, decide "GPS movement", "GPS, not moved" (the bus number reported GPS in the window but never moved 0.5 km from the terminal, so it was reporting, maybe late, and never counts as missing GPS; Codex, Nov 30), "on the board, No GPS detected" or "neither", using the same rules as the daily check (bus number from the board, GPS within 10 minutes before to 30 minutes after the scheduled time, left the terminal = moved at least 0.5 km from it). Save one small JSON per day at `rollups/v1/<date>.json` (the key #428 writes, `worker/owner-routes.ts`) in R2 (private), written once and never rewritten. The running all-time feed total lives in the Durable Object's SQL storage, not in an R2 object, so no archived object is ever overwritten (Codex, Nov 30).
4. Owner endpoints, all behind the owner key, `cache-control: private, no-store`:
   - `/v1/owner/board?stop=PABT`: newest saved board for that stop today, its saved time, and the feed card numbers. Bundle keys are by receipt time and hash, not stop, so at save time the Worker keeps one SQL row per stop (stop, newest bundle key, saved time), updated inside the existing write counter; the endpoint reads that row and does one R2 get (Codex, Nov 30).
   - `/v1/owner/collection`: the feed list, totals, and the per-route numbers for today.
   - `/v1/owner/routes?route=166&days=7`: daily rollups and the often-missing list.
   Bus numbers stay inside the Worker; the pages show trip times, not vehicle IDs.
5. No new NJ Transit requests. Everything comes from data already saved. R2 reads per page load are capped (newest board: 1 SQL read and 1 get, no list calls; stats: cached 60 seconds).

## Limits and safety
- Never changes or deletes raw archive files; rollups are new, separate files. Writes stay inside the existing daily write counter.
- No recorded feed responses, vehicle IDs, keys or local paths in the repo; tests use made-up fixtures.
- Risky in Dale (history collection, Worker deploy): the deploy waits for the owner.

## Design check (before any screen is built)
A rough version of both pages, made in the app with made-up data, goes on Drive as screenshots for the owner's yes or changes: where the "Owner data" entry sits, the board layout, the feed list, the route toggle. After his OK, a fresh helper reviews real screenshots at 390 px, English and Spanish, enlarged text, keyboard use.

## Acceptance tests
- Board: a fixture bundle for PABT shows its rows, the "saved N minutes ago" line, and the stale warning past 30 minutes; no board today shows the empty message.
- Feed numbers: ledger fixtures give the right hour/day/total, including a daily-once feed.
- Route counts: a GPS fixture series gives the right running-now, high, low (low ignores no-service hours), first and last seen.
- No GPS detected: a scheduled trip with no fix shows; one with a fix does not; wording never says "cancelled".
- Rollup: fixtures for moved, reporting but stationary, board-only and neither each land in the right bucket, and a stationary but reporting bus never counts toward the 3-of-7 missing flag; 3 of 7 missing raises the flag, 2 of 7 does not. Two departures on the same route at the same time in opposite directions keep separate flags.
- Owner key: no key or a wrong key gets 401 and no data; responses are `private, no-store`.
- Broken on purpose: changing the 0.5 km rule or the 3-of-7 rule makes a test fail.
- Every string in English and Spanish; 12-hour times; `npm run verify` passes.

## Build order
- A (no screens): route 166 schedule data, GPS counter, nightly rollup, owner endpoints, tests. Can be built now.
- B (screens): after the owner's design OK on the rough screenshots.

## Checked before building
- Reuses what Dale already has: `gtfs-realtime-bindings` 2.2.0 (Apache-2.0, maintained) for GPS, the existing ledgers, the Durable Object SQL store and owner-key check. No new package or service.
- The local daily check's board-vs-GPS rules are the tested starting point.
