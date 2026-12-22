# Handoff: current state

Updated 2026-12-22. Repository `jwchr/dale`; public app https://jwchr.github.io/dale/. Rules: `CLAUDE.md`. Decisions: `docs/DECISIONS.md`. This file is a short status page: no diary. What each pull request did is in `git log` and on GitHub; the long version of this file ended at commit b5f045e.

## Built and live
- **Site:** CI publishes main after every merge that changes the app; docs-only merges do not start a new build (version stamp top right, `v<version> · YYMMDD HHMM` in Eastern 24-hour time since #477). **Worker:** redeployed Dec 19 (#482, #486; rollover-enabled run 50502600704) and Dec 21 (#483), each with Jeff's chat OK; the current version is on `/v1/status`. The Dec 17 details that follow are the earlier deploy:, NJ Transit schedule `ac6e9f64c098`, service through 2027-01-14. It carries #476 (`RAW_OVERFLOW` turned on) and #473 (storage-outage backup, D107) and #470 (Transit Trouble daily caps) on top of #446 (ride alerts part), #451, #452 (archive cleanup), #454, #455 and #461.
- **Next rollover** about Dec 23: `qualify-enabled` (read-only) gives fresh pins; `rollover-enabled` changes the live Worker and the private collector, so it is a risky step that follows `docs/HISTORY_COLLECTION.md` and D68 and needs Jeff's OK for that deploy. Last pins (qualify run 50180758149, Dec 17): `expected_worker_version=91783dc9-6347-4d7b-822b-c4f2d1353f3b`, `canonical_context_key=ac6e9f64c098:48c8606bc1b6806b7b4b954fa0a67b234f95b0a2f8ade2caa585b8c57b140800`.
- **Look and home screen (Dec 21 to 22):** one look only, the blue Household style with a 1991 Lincoln Tunnel helix photo behind it (skins removed, Spanish paused, D109; #491, #494); Bus and Train switch at the top (#488); each bus on its own white or light blue block, a red "Just left" card with Chase that bus, a red "Get me home" button, the last tab named Settings (#495); bus details always show the map (#496); saved-data page (#482, #485); faster open (#487); chase map with Bus, Train and a grayed Car switch, Car shown as a small gray icon on a phone (#490); "Your trip" folds to one "Edit my trip" link (#498); "Try the map again" works after a failed first load (#499); the Settings tab has a sliders icon and the old skins' leftover code is gone.
- **Dashboard:** saved trips in the rider's order, next 3 or 5 buses with NJ Transit's live prediction and GPS or the schedule, source and age on each, on-time colors and usual range, one-tap reverse, "Just left" with Chase that bus, leave-by, stop sign photo, connection map; "Last bus tonight" when the next bus is a day away, and tomorrow's early buses show and lock on the right date; leave-by handles the fall-back hour.
- **Bus check and Bus Lock:** exact-bus lock (trip and date), road distance and speed, three maps, "How sure are we?", stop alerts at 3, 2 and 1 stops while Dale is open, "Keep my bus" remembered after a reload (#452), trip updates, MyBus text, backups, last bus home, Get me home (#32 steps 1 to 3).
- **Find a stop:** To New York or To New Jersey, by town, by name or stop number, or near me; corridor lines plus 22 Bergen to New York lines (D99 step 1).
- **Schedules:** full-day times for 7 days with holidays, and "What changed for my commute".
- **PABT gates:** NJ Transit's whole Port Authority departure board with live gates (D91, D105) and the gate guide.
- **Train:** live NJ Transit departure board and the New York Penn guide.
- **Text and times:** Stop names, bus destinations and town names show in normal case instead of ALL CAPS (#458, #459); Spanish printed stop names say "hacia Nueva York" (#460). Live times correct for a phone clock that is off by more than 10 seconds once the Worker sends its answer time (#455). Bug hunt fixes (#463): the PABT board age stays right when the phone clock is off, a live check still running says "checking", and the Household slogan fits on big phones. Spanish clocks use one "a. m." / "p. m." style everywhere, and the train guide shows Spanish sample times (#466). Train board status words show in Spanish (#468). Countdowns say hours, singular forms and one rounding rule; no iPhone zoom on the rename field or station picker; the location watch stops while Dale is hidden.
- **Opening and updates:** no blank app after a deploy on weak signal; an open app takes a new build quietly at a safe moment, never while a bus is followed; it reloads when the server's schedule changes; a failed save of trips shows one line.
- **Also:** Stats page (D100, D101), Data and health page, first-ride guide, tour guide, route 165 fares, English (Spanish strings kept but off, D109), home photo, opening video (D95), offline copy, crash recovery screen.
- **On Jeff's Mac, not in this repository:** a traffic recorder (launchd job `com.jeff.dale.traffic-recorder`) has saved drive times for the holiday address set since Nov 28; its "is this too much?" review is roadmap item F1.
- **Worker:** live bus feed with schedule fallback, weekly schedule rollover (D68), private statewide raw history in R2 for bus, rail, board, traffic and weather feeds (D84), nightly ghost-bus count, Transit Trouble, buses that just left (D92), arrival history for "How sure are we?", road times (D93), rail board.
- **Built, not turned on:** "Get me to New York" (`VITE_NY_NOW`) and same-hour history (`VITE_HOUR_POOL`), both waiting on Jeff; stop alerts with the phone locked (needs Jeff's two Cloudflare secrets); unusual-days day groups (#419, nothing on screen yet); town borders for Welcome cards (#208).

## Waiting on the owner
- Mock-ups on Drive "Dale mock-ups": Chase page, gate countdown with no GPS, New York direction buttons hidden (D96 to D98); Stats "Data and limits".
- Turn on "Get me to New York" and same-hour "How sure are we?" (two site settings).
- Locked-phone stop alerts: make the keys on the owner key page and set two Cloudflare secrets, then a real ride test (`docs/LOCKED_STOP_ALERTS.md`). Order matters: do it after a weekly rollover, because saving the secrets deploys a new Worker version and the next rollover then needs fresh `qualify-enabled` pins.
- Sign up for 511NY and TRANSCOM feeds, or not (both need an account).
- Rider-shared GPS (#105): roadmap only. Jeff's Nov 21 answers (on the issue) set a report lifetime of about two minutes, no bot check for now, and opt-in sharing between official updates; sharing stays off by default and asks consent before sending any location. Building it still needs an independent privacy review and its own release OK.
- Email NJ Transit developer support for stop fare zone data (D74); a draft is ready.
- Phone test on both household phones (Android Chrome and iPhone Safari): install, save a trip, reverse it, open a trip from Port Authority, go offline; also the optional settings (slogans, bilingual buttons, home photo) and a MyBus text draft without sending it.
- Printed Pascack Valley timetable and Secaucus to New York Penn trains for the train backup, when he has them.
- Should the app stay publicly reachable or be household only.
- Any new live rail access check needs his yes, at most one per 24 hours (`docs/RAIL_API_CHECK.md`).
- Rules change #489 (one outside review for regular pull requests, two for risky): waits on his answer.
- A new read-only Worker feed of all corridor buses for the 3D map: needs his OK for that deploy.
- Optional: protect `main`. Do not require the `test` check as it stands: docs-only pull requests never start it (D70).

## Next
0. **D108 (Dec 18): fix every review finding and build every dropped feature.** The order of work and the status of each item are in `docs/plans/2026-12-18-review-roadmap.md`; start there. #482 and #483 are merged and deployed (Dec 19 and Dec 21, Jeff's chat OK each time); the current Worker version is on `/v1/status`.
1. Approved, not built (D102; under D108 each visible one is built first and its real screenshots go to Jeff, no mock-up wait): count of scheduled trips that showed up, smooth chase map dot, bus crowding, per-car train crowding, a per-route score of how good NJ Transit's arrival estimates are, and Lincoln Tunnel helix traffic with refresh by tapping the time (its outside data source goes through the Control Center's API list first). D103: trains and PATH in Get me home and Get me to New York (plan #433).
2. After each rollover: compare saved bus answers a day (baseline: 11,131 on Dec 5 ET from the hourly R2 ledgers; that count leaves out logins and failed calls, so true requests are a little higher, still far under 40,000) and history writes a day, and watch for `quota-paused` (the history database allows 1,000,000 writes a UTC day; `/v1/status` shows `sqlWriteBudgetRemaining`).
3. More lines (D99): the four-county step, at a weekly rollover after Jeff's OK (`docs/plans/2026-12-06-more-lines.md`).
4. Unusual days (#395): part 1 is merged (#419). Each later part needs its own OK: saving NWS warnings in the Worker, the daily step, the history rebuild (clear the active backfill lease first, per `docs/plans/2026-12-05-unusual-days.md`), and the card line (mock-up first).
5. From D81: crossing delay from earlier buses (#251), NJ Transit performance CSVs, gtfs-diff-engine for #151.
6. True ETA backtest on the private history (#102 step 2) after an independent review.
7. Later: simpler travel screens (#113), rider stop photos (#106), tour content and Welcome cards (#99).
8. Check a route 165 fare on the live site in English and Spanish (#246, #248).
9. Recheck the three answered CodeRabbit items in #431.
10. Weekly: a read-only server health check (`/v1/status`, `/v1/collection`).

## Known problems
- R2 archive grows about 2.6 GB a day (Dec 2026); raw saving stops itself at 498 GB of reserved bytes, before the shared 500 GB guard, around June 2027 at that rate, and may meet the operation or write limits first (`docs/HISTORY_COLLECTION.md`).
- Learning store (arrival confidence) reached its old 100 MB cap on Dec 15 (99.93 MB); the Dec 15 deploy raised the cap to 400 MB (#461). It grows about 6.4 MB a day, so at that rate 400 MB lasts until about the end of January 2027 (300 MB left at 6.4 MB a day is about 47 days).
- Transit Trouble summaries are catching up after running about a week behind (still on Dec 8 on Dec 16). Cause: each step reads about 11 saved polls and the old 128-step daily cap ran out about 2 hours after 7 PM ET. The fix (512 steps a day, #470) went live Dec 16 2:28 AM ET with the weekly schedule rollover (Worker da380f3e, schedule ac6e9f64c098); it passed 128 steps the same night.
- Raw history saves: 110 polls were lost (save failed, no copy) before the saved-storage backup (#435) went live Dec 12 3:28 PM ET; none since (checked Dec 17 6:12 PM ET; that backup has saved 14). The storage-outage backup for outages longer than about 16 minutes (#473, D107) is on since Dec 17 6:06 PM ET (#476); it has not been needed yet (`overflowNow` and `overflowSaved` 0, missing still 110). To turn it off, set `RAW_OVERFLOW` to `off`, never delete the line.
- Flaky under load, pass alone: `map-errors.spec.ts` (software WebGL), `live-bus.spec.ts:268`, `locked-alerts.spec.ts:299` and `:399`, `header-wrap`. Run one `npm run verify` at a time.
- Safari on iPhone: walked in the iPhone Simulator Dec 14 and Dec 18 (dashboard, Schedules, Find a stop, PABT gates, Household; English and Spanish); a real iPhone check is still open.
- Cancellation age: a schedule row shows a cancellation only while NJ Transit's own timestamp is under 2 minutes old, then falls back to "no prediction"; a locked ride that got the cancellation stays cancelled (the lock reducer never clears it), so the two screens can differ. Unverified against saved history; check before changing.
- DST: check how NJ Transit's schedule encodes 00:00 to 02:59 on clock-change dates before March 14, 2027.
- The Port Authority gate card shows NJ Transit construction advisory 2176177; remove it when the advisory ends.
- MyBus on iPhone cannot prefill the text; the rider pastes the copied stop code (Android gets a draft).
- Home photo: an already-open second tab can keep the old photo until refresh (#168).
- NJ Transit feed quirks that affect the archive are listed in `docs/HISTORY_COLLECTION.md` ("Feed quirks").
