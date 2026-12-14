# Handoff: current state

Updated 2026-12-14. Repository `jwchr/dale`; public app https://jwchr.github.io/dale/. Rules: `CLAUDE.md`. Decisions: `docs/DECISIONS.md`. This file is a short status page: no diary. What each pull request did is in `git log` and on GitHub; the long version of this file ended at commit b5f045e.

## Built and live
- **Site:** CI publishes main after every merge that changes the app; docs-only merges do not start a new build (version stamp top right). **Worker:** version 57445d9e (Dec 12, 7:21 PM ET), NJ Transit schedule `7c948eeb46d9`, service through 2027-01-09.
- **Next rollover** about Dec 19: `qualify-enabled` (read-only) gives fresh pins; `rollover-enabled` changes the live Worker and the private collector, so it is a risky step that follows `docs/HISTORY_COLLECTION.md` and D68 and needs Jeff's OK for that deploy. Last pins: `expected_worker_version=57445d9e-93cd-4df2-ba50-5d8369ba4247`, `canonical_context_key=7c948eeb46d9:98d1b77dca1ff22062b6180c68a35fce593e7a057433d597d9e0236b8656cd2f`.
- **Dashboard:** saved trips in the rider's order, next 3 or 5 buses with NJ Transit's live prediction and GPS or the schedule, source and age on each, on-time colors and usual range, one-tap reverse, "Just left" with Chase that bus, leave-by, stop sign photo, connection map.
- **Bus check and Bus Lock:** exact-bus lock (trip and date), road distance and speed, three maps, "How sure are we?", stop alerts at 3, 2 and 1 stops while Dale is open, "Keep my bus" remembered after a reload (#452), trip updates, MyBus text, backups, last bus home, Get me home (#32 steps 1 to 3).
- **Find a stop:** To New York or To New Jersey, by town, by name or stop number, or near me; corridor lines plus 22 Bergen to New York lines (D99 step 1).
- **Schedules:** full-day times for 7 days with holidays, and "What changed for my commute".
- **PABT gates:** NJ Transit's whole Port Authority departure board with live gates (D91, D105) and the gate guide.
- **Train:** live NJ Transit departure board and the New York Penn guide.
- **Version stamp** top right on every screen: version plus the Eastern day and time of the build (#457). Stop names, bus destinations and town names show in normal case instead of ALL CAPS (#458, #459); Spanish printed stop names say "hacia Nueva York" (#460). Live times correct for a phone clock that is off by more than 10 seconds once the Worker sends its answer time (#455). Bug hunt fixes (#463): the PABT board age stays right when the phone clock is off, a live check still running says "checking", and the Household slogan fits on big phones. Spanish clocks use one "a. m." / "p. m." style everywhere, and the train guide shows Spanish sample times (#466).
- **Also:** Stats page (D100, D101), Data and health page, first-ride guide, tour guide, route 165 fares, six styles, English and Spanish, home photo, opening video (D95), offline copy, crash recovery screen.
- **Worker:** live bus feed with schedule fallback, weekly schedule rollover (D68), private statewide raw history in R2 for bus, rail, board, traffic and weather feeds (D84), nightly ghost-bus count, Transit Trouble, buses that just left (D92), arrival history for "How sure are we?", road times (D93), rail board.
- **Built, not turned on:** "Get me to New York" (`VITE_NY_NOW`) and same-hour history (`VITE_HOUR_POOL`), both waiting on Jeff; stop alerts with the phone locked (needs Jeff's two Cloudflare secrets); unusual-days day groups (#419, nothing on screen yet); town borders for Welcome cards (#208).
- **Merged, waiting for the next Worker deploy:** the `worker/ride-alerts.ts` part of #446; fewer repeat gate checks while the Port Authority board is fresh (#451); the `worker/busdv-archive.ts` cleanup in #452; NJ Transit pull fixes (#454: a bad bus token is refused, DELETED trips count as cancelled, station schedule retries capped). The answer-time header for the phone clock fix (#455).

## Waiting on the owner
- Worker deploy for the larger storage caps (D106, merged, not deployed): waits for Jeff's one-line chat confirmation. The arrival-confidence learning store fills its old 100 MB cap about Dec 15 or 16 without it.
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
- Optional: protect `main`. Do not require the `test` check as it stands: docs-only pull requests never start it (D70).

## Next
1. Approved, not built (D102, each visible one after a mock-up and Jeff's yes): count of scheduled trips that showed up, smooth chase map dot, bus crowding, per-car train crowding, a per-route score of how good NJ Transit's arrival estimates are, and Lincoln Tunnel helix traffic with refresh by tapping the time (its outside data source goes through the Control Center's API list first). D103: trains and PATH in Get me home and Get me to New York (plan #433).
2. After each rollover: compare saved bus answers a day (baseline: 11,131 on Dec 5 ET from the hourly R2 ledgers; that count leaves out logins and failed calls, so true requests are a little higher, still far under 40,000) and history writes a day, and watch for `quota-paused` (the history database allows 1,000,000 writes a UTC day; `/v1/status` shows `sqlWriteBudgetRemaining`).
3. More lines (D99): the four-county step, at a weekly rollover after Jeff's OK (`docs/plans/2026-12-06-more-lines.md`).
4. Unusual days (#395): part 1 is merged (#419). Each later part needs its own OK: saving NWS warnings in the Worker, the daily step, the history rebuild (clear the active backfill lease first, per `docs/plans/2026-12-05-unusual-days.md`), and the card line (mock-up first).
5. From D81: crossing delay from earlier buses (#251), NJ Transit performance CSVs, iPhone Safari check in the iOS Simulator, gtfs-diff-engine for #151.
6. True ETA backtest on the private history (#102 step 2) after an independent review.
7. Later (#153): simpler travel screens (#113), rider stop photos (#106), tour content and Welcome cards (#99).
8. Check a route 165 fare on the live site in English and Spanish (#246, #248).
9. Recheck the three answered CodeRabbit items in #431.
10. Weekly: a read-only server health check (`/v1/status`, `/v1/collection`).

## Known problems
- R2 archive grows about 2.6 GB a day (Dec 2026); raw saving stops itself at 498 GB of reserved bytes, before the shared 500 GB guard, around June 2027 at that rate, and may meet the operation or write limits first (`docs/HISTORY_COLLECTION.md`).
- Learning store (arrival confidence) was 92 of 100 MB on Dec 14 and grows about 6.4 MB a day; it fills about Dec 15 or 16 unless the #461 caps deploy.
- Transit Trouble summaries run about 6 days behind (on Dec 8 as of Dec 14). Its 128 daily steps (about 28 saved polls each) all run in the first hour after 7 PM ET and cover about 1.25 days, so it gains roughly a quarter day per day; a second reading is needed to confirm. Raising the step cap is a Worker change and needs a deploy.
- Flaky under load, pass alone: `map-errors.spec.ts` (software WebGL), `live-bus.spec.ts:268`, `locked-alerts.spec.ts:299` and `:399`, `header-wrap`. Run one `npm run verify` at a time.
- Safari on iPhone: walked in the iPhone Simulator Dec 14 (dashboard, Find a stop, stop page); a real iPhone check is still open.
- Cancellation age: a schedule row shows a cancellation only while NJ Transit's own timestamp is under 2 minutes old, then falls back to "no prediction"; a locked ride that got the cancellation stays cancelled (the lock reducer never clears it), so the two screens can differ. Unverified against saved history; check before changing.
- DST: check how NJ Transit's schedule encodes 00:00 to 02:59 on clock-change dates before March 14, 2027.
- The Port Authority gate card shows NJ Transit construction advisory 2176177; remove it when the advisory ends.
- MyBus on iPhone cannot prefill the text; the rider pastes the copied stop code (Android gets a draft).
- Home photo: an already-open second tab can keep the old photo until refresh (#168).
- NJ Transit feed quirks that affect the archive are listed in `docs/HISTORY_COLLECTION.md` ("Feed quirks").
