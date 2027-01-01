# Roadmap from the Dec 18, 2026 full review (D108)

Jeff ordered every review finding fixed and every dropped feature built (D108). This is the order of work
for whichever chat builds it. The full report with file and line for every item is private (Drive,
"Dale full review - 2026-12-18", plus the reviewer files beside the Control Center's records); security and
privacy items are named there, not here, because this repository is public.

Rules that still apply to every item: `CLAUDE.md` (source and age on live data, English and Spanish, no silent
bus switch), one pull request per bug family, CodeRabbit plus Neon on every pull request, two outside reviews
and Jeff's yes for each Worker deploy. D108 lifts the wait for a mock-up before building; each new visible
piece is still shown to Jeff as a real screenshot once it is built, and he can change or pull it.

Status words: **open**, **in progress** (pull request number), **done** (pull request number). Update this
table in the pull request that finishes an item, and delete the file when every row is done.

## A. App bugs (no Worker deploy)

| # | Item | Where | Status |
| --- | --- | --- | --- |
| A1 | Blank app after a deploy on weak signal: a newer page replaces the saved one only once its files are saved too | `public/sw.js` | done, #481 |
| A2 | An open app learns about a new build and takes it at a safe moment (never while a bus is followed) | `src/data/appUpdate.ts`, `public/sw.js` | done, #481 |
| A3 | An open app reloads itself after the server's schedule changes, so live buses do not silently stop | `src/data/liveSchedule.ts`, `src/ui/App.tsx` | done, #481 |
| A4 | Ask the browser to keep saved trips; one line when a save fails | `src/ui/App.tsx`, `src/domain/favorites.ts` | done, #481 |
| A5 | Small lazy files saved at install; unchanged files carried over between builds | `public/sw.js`, `vite.config.ts` | done, #481 |
| A6 | "Last bus tonight" mark when the next bus is more than 22 hours away (Friday, Saturday, holiday eves) | `src/domain/rescue.ts` | done, #480 |
| A7 | Earlier buses and lockable trips that belong to tomorrow's service date; last-return coverage from the return line's own calendars | `src/domain/schedule.ts`, `earlierBuses.ts`, `lastReturn.ts` | done, #480 |
| A8 | Wording: hours in long countdowns, singular forms, one rounding rule for "in N min" | `src/ui/i18n.ts` and string files | done, #480 |
| A9 | iPhone zoom on the rename field and the station picker; location watch stops while Dale is hidden | `src/ui/styles.css`, `usePhoneFix.ts` | done, #480 |
| A10 | Stale text (measured lines, "Preview only", "milestone M3"); two Spanish fits | string files, `styles.css` | done, #480 |
| A11 | Fall-back hour in leave-by; saved-lock and live-answer hardening | `src/domain/leaveBy.ts`, `lockStore.ts` | done, #480 |
| A12 | Opening shows the saved copy first and checks in the background (today it can wait 7 seconds) | `public/sw.js`, `src/data/liveSchedule.ts` | done, #487 |
| A13 | Phone Back on a quick second press (Android): test on a phone first, fix if real | `src/ui/App.tsx` | built (#599), live Dec 26; a look on the phone is left |
| A15 | "Scheduled only" explanation opens on tap, not only on hover | `src/ui/App.tsx` | done, #501 |

## B. Worker fixes (each deploy needs Jeff's yes and two outside reviews)

| # | Item | Where | Status |
| --- | --- | --- | --- |
| B1 | Slow storage must not stall the next NJ Transit requests: a save that times out goes to the hold, and the poll moves on | `worker/raw-archive.ts` | done, #483 |
| B2 | A rider's request waits at most 2 to 3 seconds for an in-progress NJ Transit fetch, then gets the saved answer with its age | `worker/service.ts` | done, live Dec 25, 8:46 PM ET |
| B3 | "Saving raw data" light reads the age of the newest save, not only the reason code | `worker/` health | done, live Dec 25, 8:46 PM ET (#571) |
| B4 | No false red light after a backup episode; backlog drains at least as fast as answers arrive | `worker/raw-archive.ts` | done, #483 |
| B5 | Train board keeps the last good board through one failed call | `worker/` rail board | done, #486 |
| B6 | One failed NJ Transit login retries sooner than an hour | `worker/` bus login | done, #486 |
| B7 | Rate limit on public reads; minimum length for the owner secret; stop recording wrong codes past the cap | `worker/service.ts`, `read-limit.ts`, `owner-history.ts`, `ride-alerts.ts` | done, live Dec 25, 8:46 PM ET (300 requests a minute per address) |
| B8 | Transit Trouble reads the fresh local copy like the other stats jobs (short plan first); weather and miles filled in | `worker/transit-trouble-summary.ts` | open: the fresh copy and the weather comparison (D127; it waits for more storm days). Miles are on Stats, from their own nightly count |
| B9 | Cheaper proof than a full read-back after every save (plan first); a read-back drill script that opens a raw file from the archive (G4 changes how saves are proved; plan them together) | `worker/raw-archive.ts`, `scripts/` | done: plan #583; all ten feeds packed since Dec 30, a whole day at 42% of the write limit (#727) |
| B10 | Road distances, never straight-line, in feet and miles, in Near me and Get me home (was A14; the walking-distance source goes through the "Checked before building" step and is fetched by a Worker route, so it follows the B rules) | `worker/`, `src/ui/rescueStrings.ts`, `i18n.ts` | done, #584 |

## C. Saved data that no screen shows (D108: "make a page for each ... a link on the main page")

One Worker route serves the newest saved answer of each source with its source name and age; the app gets a
"Saved data" page per feed, reached from one link at the bottom of the main page. Looks come later (D108).

Limit (D77: "Only aggregate history totals may be public"; the app and its Worker reads are public): these
pages show only the newest reading of each feed, the same kind of current data the app already shows for buses,
each with its source and age. They never list or open the private archive. Looking back through saved history
stays behind the owner key (`docs/OWNER_HISTORY.md`) until Jeff says otherwise in a new decision. Each source's
terms for showing its data are checked and listed in the pull request before its page ships; a source whose
terms do not allow it gets an owner-key page instead.

| # | Item | Status |
| --- | --- | --- |
| C1 | Worker route for the newest saved answer per source (Port Authority crossing times and crossing alerts, 511NJ incidents, Port Authority crossing and terminal incidents, PATH arrivals and alerts, NJ Transit bus, rail and light rail advisories and customer notices, weather) | done, #482 |
| C2 | App pages, one per feed, plus the link at the bottom of the main page; English and Spanish; source and age on every page | done, #482 |
| C3 | Then: an alert line on the saved trip and a tunnel line on the dashboard, replacing "Dale doesn't check NJ Transit alerts yet." | done, #561 |

## D. Finished features to turn on

| # | Item | Status |
| --- | --- | --- |
| D1 | "Get me to New York" (`VITE_NY_NOW`) and same-hour history (`VITE_HOUR_POOL`): two site settings, then a live check | done: "Get me to New York" is on; same-hour history is always on since Dec 31 (the switch is gone), on the bus page too |

## E. Approved features never built

| # | Item | Decision | Done when | Status |
| --- | --- | --- | --- | --- |
| E1 | Count of scheduled trips that showed up; per-route score of NJ Transit's estimates | D102 | Stats shows, per route and day, scheduled trips vs trips seen live, and how far NJ Transit's estimates were off, with the sample size | in progress: the trip count is live; the estimate score follows `docs/plans/2026-12-26-estimate-score.md` (steps 1 and 2 done: #611, #615) |
| E2 | Smooth chase map dot | D102 | The bus dot glides between reports instead of jumping, and never moves past the last reported position | done, #501 |
| E3 | Bus crowding; per-car train crowding | D102 | Where the feed carries crowding, the bus or train shows it with source and age; where it does not, nothing is shown | done, #579, live Dec 26 |
| E4 | Lincoln Tunnel helix traffic, refreshed by tapping the time (its outside data source goes through the Control Center's API list first) | D102 | See the item | done (#601), live and checked Dec 26: the tunnel line under a saved trip is a button that asks Port Authority's reading again. No new source was needed: that reading runs along Route 495 from the Turnpike to New York, helix included |
| E5 | Trains and PATH in Get me home (`docs/plans/2026-12-10-trains-and-path-home.md`) | D103 | See the plan | done: the train timetable and trip finder #592; the train cards #603; live train times on the server (#609) and on the cards (#614); live PATH times on the server (#612) and the PATH line on both trip screens, Dec 26 |
| E6 | Gate countdown without GPS; hide direction buttons while in New York; Chase page redesign | D96, D97, D98 | See the decisions | built Dec 27 |
| E7 | "Get me close" and "To my doorstep" | D88 | See the decision | done: #610, live Dec 26 |
| E8 | Chase by car: which stop the car can still reach first; open that stop in Google Maps (a map link or the phone's share sheet, which Android Auto picks up) | chat, Nov-Dec | Chase by car names the stop to drive to with routed drive minutes, and one tap opens it in Google Maps | in progress: follow and intercept, then Catch it by car (#590, #597), live Dec 26; the driving screen #604, live Dec 26 |
| E9 | Alert when a gate is assigned; gate-change notice | chat, Nov 28 | While Dale is open, following a Port Authority bus shows its gate, and a banner and one buzz tell the rider when a gate is posted or changes | done Dec 25, #557 (alerts on a locked phone still need the owner's secrets) |
| E10 | Top speed, current speed and Dale's own arrival estimate on the bus check page | chat, Nov 28 | The bus check page shows the bus's current and top speed and Dale's estimate next to NJ Transit's, each labeled with its source | done Dec 25, #558 |
| E11 | Desktop layout (the app is phone width on a big screen) | chat, Dec 2 | A wide screen matches the Dec 2 desktop mock-up Jeff liked, and the 390 px phone layout is unchanged | done Dec 25, #570 |
| E12 | Rider toggle, top right, between the two household riders, with each one's top places first | chat, Dec 4 | What each side shows is settled with Jeff first (his Dec 4 question is still open); then the toggle switches riders and puts that rider's places first | open |
| E13 | Data page totals for the past day, 7 days and month (today "N/A"); Stats link easier to reach | chat | No "N/A" for a period that has saved data; Stats is one tap from the main page | done (#576); the totals count since Dec 25, 8:41 PM ET |
| E14 | Fare zones on the main page | chat, Dec 5 | The main page shows the fare zone of the saved trip's start and end stops | done, #560 |
| E15 | Detour watching | chat | A saved trip shows a line when NJ Transit posts a detour for its route | done, #561 (with C3) |
| E16 | Storm center | chat | One page collects active weather alerts and road conditions for the commute, each with source and age | done Dec 26 (#588), live |
| E17 | Train lateness stats | chat | Stats shows train lateness by line like it does for buses, with the sample size | plan merged (#598, `docs/plans/2026-12-26-train-lateness.md`); counting rules #602; the nightly count is live since Dec 26 (#613, read speed #617); done: the Stats card (#616) shows since Dec 26 |

## F. Housekeeping

| # | Item | Done when | Status |
| --- | --- | --- | --- |
| F1 | Mac traffic recorder: the "is this excessive?" review, and write it down in `docs/HANDOFF.md` | HANDOFF says whether the recorder runs, how much it pulls a day, and why that is or is not too much | done Dec 22 (HANDOFF) |
| F2 | Hudson County counts on Stats from a better source; a lasting fix for the learning store cap (fills about Jan 31, 2027) (lasting fix: see G9) | Hudson counts come from a source with real data, and the learning store has room past Jan 31, 2027 | done: lasting fix with G9 (Dec 27, 2026); Hudson counts from the finer Census outline (Dec 31, 2026; the low 83% was mostly open water in the check, about 1 bus in 30 was really in the wrong county) |
| F3 | CI: split the browser tests in two; Node 24 before Apr 30, 2027; replace one helper library to clear the 3 moderate warnings | See the item | split done Dec 25; the warnings are gone (`npm audit`: 0, Dec 25); Node 24 done Dec 25 (#573) |
| F4 | Simpler: one "what else can I take" place, fewer appearance controls, one sentence set for "no live estimate", one Stats entry | Each of the four exists in one place only | done Dec 26, 2026: other buses, cars and Penn on one screen; the unused dark look removed; one set of sentences; Stats opens from the main page only |
| F5 | Repository settings the builder may change without a secret: auto-delete merged branches, description | See the item | done Dec 22 (settings changed) |

## G. Methods audit (Jeff, Dec 18: "is there a better way ... are we taking the best approach?")

The audit (Drive, Gemini Reviews: "Dale methods audit - 2026-12-18.md") keeps the overall setup and the live bus
math. Rows in its order of value; Worker rows follow the B rules.

| # | Item | Done when | Status |
| --- | --- | --- | --- |
| G1 | Daily copy of closed archive days to the Mac | Each closed day is copied and its file count and hashes checked against the archive | open |
| G2 | Stats lateness rebuilt on GPS arrivals, one count per trip at one fixed stop (today it reads "stopped at" reports NJ Transit does not send) | Stats shows trips checked, 5+ and 10+ late and the worst trip from GPS arrivals, with a new method version | done, #519 and #539 |
| G3 | Accuracy check: NJ Transit's predictions and the "Usually" range scored against GPS arrivals (offline script, private archive) | A dated result file gives error by how far ahead the prediction was, and the range's real coverage | done Jan 1, 2027: both results are in `docs/ETA_BACKTEST.md`. NJ Transit's 10-minute estimate came within 3 minutes 82% of the time; the history interval held 57%, not 80%, with this few days, so it is run again with more weeks |
| G4 | Raw archive packed per feed every 15 minutes, each answer kept byte for byte with its own hash (plan first) (plan together with B9) | Plan reviewed; then packs restore every answer exactly and writes drop by about 95% | done: plan #583; all ten feeds packed since Dec 30, a whole day at 42% of the write limit (#727) |
| G5 | "Measured on N of the last M scheduled days" on the history card and the dashboard range | The card names measured and scheduled days; no-show days are never folded into the histogram | done: live since Dec 27, 2026 (#630, #644) |
| G6 | Bus check headline from the band holding the middle trip; "It varies" when no band holds most | The headline can no longer contradict the bars | done, #501 |
| G7 | Holidays, Christmas week and storm days kept out of ordinary weekdays (`docs/plans/2026-12-04-unusual-days.md`) | See the plan | done, live since Dec 27, 2026 (#645, #647, #648) |
| G8 | Polls on a fixed 30-second grid | Polls per feed per day within 1% of 2,880, and each API still under 40,000 a day | done: #591, live Dec 26, 2026; on Dec 31 (UTC) each feed was saved 2,872 to 2,877 times of 2,880 (vehicle positions, twice as often, 5,746 of 5,760), longest gap 68 s |
| G9 | Learning store keeps one small row per measured arrival, with a method version (this is the lasting fix for F2) | Cells are rebuilt from rows by query, and the store has room past Jan 31, 2027 | done: every arrival kept by day (#578, #580, #581, #586), checked in full and answering since Dec 27, 2026 (#644). The old table is still written until Jeff says it may go |
| G10 | Daily trend numbers from the 6-hour fresh copy; method changes and backtests on the Mac copy | Stats are never more than a day behind | open |
| G11 | Small: ghost buses judged by stops passed in order; "miles driven" ignores GPS steps under 25 m | Each with a test | measured Dec 25 on saved data, neither helps: on Dec 23 the stops rule would have called at least 20 late buses no-shows and settled at most 9 other trips of 577, and the 25 m rule changes miles by about 0.4%. **Dropped** (Jeff, Dec 26, 2026, D124) |

## Waiting on Jeff (one ask, through the Control Center)

Each Worker deploy when its pull request is reviewed; the security and privacy decisions in the private report;
the stop-sign photo question; moving hosting to Cloudflare; the TRANSCOM sign-in.
