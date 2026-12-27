# Dale V1 contract

The canonical, short definition of V1. Source: master spec v1.3 (archive) as amended by the independent review of 2026-10-31 and the owner's approvals the same day (`docs/DECISIONS.md`). Each issue links to the requirement ID it serves.

## Who and where
Household tool for Jeff and one other household rider. Bergen County corridor to and from Port Authority Bus Terminal. QA routes 163, 164, 165, 165T, both directions. More lines load (the corridor lines, and since D99 step 1 the Bergen to New York lines) but are not QA'd.

## V1 must do
| ID | Capability | Milestone |
| --- | --- | --- |
| UX-01/02 | Zero-tap home: saved commutes in the rider's order, next 3 or 5 departures, one-tap reverse | M1 ✅ demo, ✅ printed route 165 (D42) with the Port Authority gate on rows that board there, M2 real |
| UX-03 | Stop search by name or code; wrong-side-of-street guard | M1 ✅ demo, ✅ printed route 165: town-first search, every reachable stop, guard through named twins, reverse from across the street |
| UX-04 | All-day timetable, 7 days, holidays, after-midnight trips, DST-safe, 12-hour times | M1 ✅ demo, ✅ printed route 165 (after-midnight, DST as printed with notes, holiday warning: the print has no holiday times), M2 real |
| BUS-01/02 | Exact-bus lock keyed to trip + service date; a waiting lock keeps its fixed boarding stop. A following lock has no boarding stop and makes no boarding, “left” or “missed” claims. After an official report beyond the chosen stop, keep that stop for comparisons and stop boarding alerts. Choose a later stop only by explicit rider action; signal age/history, explicit estimates, waiting reports and foreground screen wake (`docs/BUS_LOCK.md`) | ✅ live with NJ Transit's feed as the bounded pilot (D52; sustained-data and real-ride acceptance still open, `docs/LIVE_BUS_PILOT.md`); shared rider reports later (#64, #105) |
| GATE-01/03 | Port Authority gate and door per departure from NJ Transit DepartureVision; usual gate before posting; gate-change push | GATE-01 posted gates ✅ live (on departures and the full Port Authority board, D91 and D105); usual gate before posting not yet (demo only); GATE-03 later |
| UX-10 | Stop alerts 3, 2 and 1 stops before getting off, sent by the server from the locked bus (Web Push) | ✅ while Dale is open, made on the phone; the server Web Push part is built, waiting on the owner's keys and a real ride (`docs/LOCKED_STOP_ALERTS.md`) |
| UX-09 | Ticket-before-boarding warning at Port Authority; Tap & Ride guidance in NJ; zone count only from a real fare table | M1 ✅ PABT warning, M4 ✅ printed route 165 cash fare and zone count, ✅ Tap & Ride steps in the guide |
| UX-07 | First-time-rider guide, English and Spanish | M1 ✅ languages, M4 ✅ route 165 first-ride guide |
| MAP-01/02 | Geographic map (MapLibre + OpenStreetMap); Clean, dark, Turnpike styles | ✅ live (D47: self-hosted OpenStreetMap, light and dark), with stop coordinates from NJ Transit's schedule |
| OFF-01 | Offline: last known schedule with its age | M1 ✅ service worker, M4 ✅ network timeout and saved-copy age |

## Not in V1
Gate cards with photos (GATE-02; D90, owner: "Gate cards are not important") until the owner asks again. Native app, widgets, watch, Live Activities; personal identity/location sharing (D44 permits only future separate opt-in to contribute a bus-trip location); Smart ETA model; 511 incidents; indoor live dot; Parkway, subway and atlas skins; personal stats; Casting Director bridge; e-ink display; public launch.

## Owner additions

Later owner decisions that add to V1 are recorded once, in `docs/DECISIONS.md` or, once finished, `docs/DECISIONS-archive.md`: D45 (fare zones, rescue search, last return, capacity, get-off guidance), D48 and D49 (New York Penn guide and supplied timetables; the comparison must cover the final leg from Port Authority to Penn, the full return chain and rider-entered walking time), D51 and D52 (live bus feed), D53 (next 165T cue), D54 (upcoming-first home, destination arrival), D56 and D57 (Bus/Train selector, rail preview), D60 (private history), D90 (bus check and chase first; gate cards out), D99 (more lines), D100 (Stats page). The live server runs on Cloudflare Workers Paid (D85).

## Done means
Tests prove it (`npm run verify`), the Pages build shows it, and for live features the owner's real rides confirm it (M3 acceptance in the review doc).
