# "Get me the fuck to New York" screen (December 4, 2026)

Owner request (Jeff, Dec 4, 2026): one button that lists every bus he can still catch to Port
Authority, fastest first, counting the drive to each stop. Title "Get me the fuck to New York",
Spanish "Llévame a Nueva York ya". Look approved on the v11 mock-up (Drive, "Dale - Get me to New
York mock (English|Spanish)", Jeff: "Yes, final"). Road routing: D93. Risky: precise rider location
leaves the phone, a new Worker route and a Worker deploy.

## What the rider sees
1. **Entry**: on the home screen, the trip button that today reads "Other ways" when the trip ends at
   Port Authority opens this screen instead (same place, new label). Nothing else on home changes.
2. **Start from**: "Where I am" (phone GPS, `enableHighAccuracy`) or "Home". Home is saved on the
   phone only (localStorage), set with one tap from the current GPS fix. Never sent to GitHub, never in
   the build.
3. **When**: Now / Leave at / Arrive by, with a time box for the last two (a time already past means
   tomorrow).
4. **Lines**: one checkbox per nearby base line (all on by default).
5. **Cards** (v11 look): dark board card, line color on the left stripe; LED sign with the route
   number, "NEW YORK" big and the route words (TURNPIKE EXPRESS, LOCAL VIA ...) small under it; the
   glowing "Live GPS" button to the right of the sign when live evidence exists, else the word
   "Scheduled"; three flap-tile rows (am/pm one lowercase tile): Leave home/Leave now with
   "0.3mi · 🚗1 min · 🚶6 min" on one line, "Bus arrives at <stop>, <town>", "Arrives at Port
   Authority"; then "Total time: 39 min / 33 min by bus" on one line. The first card has a red
   "Fastest" tag on the left and a gold outline. No live/scheduled word next to each time (the Live
   GPS button carries that). Tapping Live GPS opens the existing bus check inline.
6. **Footnote**: "Road times: typical traffic, not live. Data © OpenStreetMap contributors (ODbL),
   routing by FOSSGIS." with a "Report a map error" link (openstreetmap.org/fixthemap).

English and Spanish for every string, 12-hour times, 390 px with no clipping (the drive line and the
sign must fit; Spanish "GPS en vivo" included).

## How it works
- **Candidate stops** (pure TypeScript, `src/domain/nyNow.ts`, unit tests): stops before Port
  Authority with pickup, on the corridor base lines, within a 3-mile straight-line prefilter (4,828 m).
  The prefilter only limits the request; riders never see a straight-line distance.
- **Road times**: the phone posts `{ origin, stops: [{id, lat, lon}] }` to a new Worker route
  `POST /v1/road-times` (max 40 stops). The Worker checks every coordinate is finite and inside a
  fixed New Jersey/New York box, then calls FOSSGIS OSRM `table` with `sources=0`: `routed-car`
  (duration, distance), then at least 1.1 s later `routed-foot` (duration). It returns minutes and
  road miles per stop id, the time it asked, and `source: "FOSSGIS OSRM"`. Stops over 3 road miles
  are dropped on the phone.
- **Precise location** (Jeff, D93): coordinates are sent as the phone reports them (5 decimals), not
  rounded. Privacy limits instead: only the Worker calls FOSSGIS, so the rider's IP and phone never
  reach it; the Worker stores nothing, has no cache, writes no coordinate to any log or archive, and
  Worker observability stays off (`worker/wrangler.jsonc` `"observability": { "enabled": false }`).
  FOSSGIS states it keeps route requests in its server log; the plan accepts that (D93).
- **FOSSGIS terms** (routing.openstreetmap.de/about.html, checked Dec 4): valid User-Agent and
  correct referrer, one request per second at most, no scraping or heavy use; requests are saved in
  their server log. The Worker sends `User-Agent: Dale/<version> (+<site>/#about)` and
  `Referer: <site>`. One-per-second is enforced across all Worker copies by a small Durable Object
  (`RoutingGate`, new migration tag) that spaces calls at least 1.1 s apart and refuses (429 to the
  phone) when more than 4 calls are waiting. The base URL is a Worker setting `ROUTING_BASE_URL`
  (added to deploy-live-worker `existingNames` and test bindings), not hard-coded.
- **Contact email**: the operator email Jeff chose is shown in Settings → Data source. It is a build
  setting (`VITE_CONTACT_EMAIL`, a GitHub repository variable), never written into the repository.
  Missing setting: the line is hidden, the build still passes.
- **Saved home times**: after a successful Home search, the phone keeps that answer in localStorage
  keyed by home + stop ids, with the date it was asked; reused for 30 days, so Home usually sends
  nothing. "Where I am" answers are kept only for the open tab (sessionStorage).
- **Ranking** (`nyNowOptions`): Now = first to Port Authority first; Leave at = closest leave time at
  or after; Arrive by = latest arrival not after the time. A bus counts only if the drive plus a
  2-minute park-and-walk margin gets the rider there first. One card per bus (the stop that lets you
  leave latest). Up to 15 cards.
- **Live evidence**: the existing `useLiveDepartures` / `departureEvidence` per card; only kind
  `live` lights the Live GPS button (with its age). Never invented, unknown is allowed.
- **When routing fails** (FOSSGIS down, 429, timeout 8 s, bad answer): a banner "Road times
  unavailable", no drive or walk numbers and never straight-line miles. With saved home times, show
  them with their date ("Road times from Nov 30"). With none, cards still list buses by Port
  Authority arrival with the note "Travel time to the stop is left out" and no Fastest tag.
- **Backup**: OpenRouteService only if FOSSGIS refuses Dale; it needs a sign-up, so Jeff's yes first.

## Tests
- Unit: candidates (pickup, before PABT, prefilter edge), ranking in all three modes, the 2-minute
  margin, one card per bus, road-mile 3-mile cut (a stop at 2.9 vs 3.1 road miles), failure fallback.
- Worker: validation (NaN, outside the box, 41 stops), spacing of the two calls ≥ 1.1 s, the gate
  refusing a 5th waiting call, User-Agent/Referer sent, `ROUTING_BASE_URL` used, FOSSGIS error →
  503 with no coordinates in the body or logs (spy on `console`), nothing written to R2 or KV.
- e2e (Pixel 7, mocked `/v1/road-times` and live feed): en and es, 390 px, sign and drive line fit,
  Fastest tag, Live GPS opens bus check, failure banner, saved home times with date.
- Sensitivity: break the 2-minute margin and the 3-mile cut once in a scratch copy; the tests must fail.

## Design check
The v11 mock-up is approved. Before the PR leaves draft, a fresh helper that never saw the code
reviews real screenshots (390 px, English and Spanish, enlarged text, keyboard) against the Drive
mock-up; real findings fixed and listed in the PR.

## Release
Codex builds (one task, tests above as acceptance). Reviews per the rules (risky: two outside
reviewers). The Worker deploy and turning the screen on for riders wait on Jeff's OK; deploys keep the
backfill lease rule (no deploy while the backfill runs).

## Checked before building (Dec 4, 2026)
- FOSSGIS OSRM public server (routing.openstreetmap.de): free, no account; terms above; already
  returns real road miles and minutes in the mock. Used. Council of AI, all three seats, no dissent
  (case DALE-ROUTING-20261204).
- OpenRouteService (HeiGIT): free tier needs a sign-up and key; kept as backup only.
- Google Distance Matrix / Mapbox Matrix: need an account with a card on file. Not used.
- Self-hosted OSRM or Valhalla: no third party sees location, but a server to run and keep current. Not used.
- Map data: OpenStreetMap, ODbL; attribution in the footnote.
