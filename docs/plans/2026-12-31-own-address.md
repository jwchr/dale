# Dale at its own address

Jeff, Dec 31, 2026, about 2:35 PM ET, asked whether Dale should have a proper dale.jeffchristman.com address, after hearing what it costs (the home screen icon, his own photo and stop alerts are set up again on each phone): "change it." It replaces the forward of D128 (D147). Not before the January 1 checks, at a quiet hour, and he is told before it starts and when it is done.

## What changes for a rider

`dale.jeffchristman.com` opens Dale and stays in the address bar. The old address keeps opening Dale and passes the saved trips along.

## How

**The new address is served by Dale's own server.** The name already sits at Cloudflare with a working certificate, where one rule forwards it. That rule goes, and a route sends the name to `dale-live`, which fetches each file from the GitHub copy and hands it on (about 25 lines at the top of the Worker, before anything that touches riders' data). One build and one publish, as today.

| | This plan | GitHub's custom domain (#638, Dec 27) |
| --- | --- | --- |
| Certificate | There today | GitHub makes one after the name points at it: minutes to a day without https |
| Someone else claiming the name | Cannot: it never leaves this Cloudflare account | Possible while the name points at GitHub unclaimed |
| Old address | Stays a working Dale | GitHub redirects it, and only a phone that has already run the new code can bring its trips |
| Way back | Turn the rule on again: seconds | Undo two services; phones keep GitHub's permanent redirect |
| Public DNS | Unchanged | Changed |
| Cost | One more server request per file, inside the plan's 10 million a month | None |

- Only `GET` and `HEAD` for that host, `http` goes to `https`, no cookie or address of the rider is passed to GitHub, and nothing is kept in Cloudflare's cache, so a new version shows as soon as it does today. The Worker's own paths (`/v1/...`) are not served on this name.
- `wrangler deploy` leaves a route alone when its settings name none (read in wrangler's code, `routesOnly.length > 0`), so ordinary deploys do not touch it. After each deploy `check:real` opens both addresses.
- If GitHub ever refuses Cloudflare's machines, phones open their saved copy as they do in the tunnel, and the rule goes back on.

**The build uses relative paths** (`BASE: ./`), so the same files work at `/dale/` and at `/`.

**The server answers both addresses.** One list in `worker/origins.ts` replaces the six places that name `https://jwchr.github.io`. Live before anything else changes; the old one stays for good.

**Saved trips.** A browser keeps them per address, so one page must hand them to the other, after the `#`, which no server sees.
1. A phone opening the new address for the first time, with nothing saved there, goes once to `https://jwchr.github.io/dale/?bring=1`, which sends it straight back with what it has. Typing the new address or using the old short bookmark therefore keeps the trips.
2. A phone opening the old address is sent on the same way, once the switch is on (`VITE_OWN_ADDRESS`), if the new address answers within three seconds. Without signal the old copy opens as it does today.
3. The new address takes them only from a page of the old address, only Dale's own keys, only text, and never over trips already saved there. Not sent: the Charge sign-in key (one tap signs in again), stop alerts, the clock check.
4. An iPhone home screen icon has storage of its own that Safari cannot reach. The old icon stays as it is and keeps working. What a new icon can take along is measured in the simulator before the switch, and the steps for that phone say what was found.

**Charge sign-in.** Google's sign-in comes back through Dale Drive to the old address, where the phone's secret for the new one is not. Dale Drive needs to accept the new address as a second fixed way back, and to be live with it before the switch.

## Order

1. This plan reviewed.
2. The code, with two outside reviews: relative build, both addresses, the hand-over, the served name. Published and deployed; nothing changes for riders, and the old address is checked live.
3. Dale Drive's second way back is live.
4. Rehearsal: the Cloudflare rule lets through only a browser with a test cookie, and the whole list below is walked at the real address before anyone else gets there. The route is added at this step.
5. Quiet hour, Jeff told first: the rule is turned off, the list is walked again, then `VITE_OWN_ADDRESS` is set and the site published, so the old address starts sending phones on.
6. Told: Jeff with the phone steps, the Control Center (family dashboard tile), Dale Drive.

**Checked at steps 4 and 5:** schedule and live buses, map and air photos, trips carried over both ways, location, Charge sign-in and a typed price, stop alerts asked for again, offline start, app update after a publish, Android Chrome and iPhone Safari, http, an unknown path.

**Way back:** turn the forward rule on again, and unset `VITE_OWN_ADDRESS` and publish. The old address still has every trip saved before the move; ones added after it are only at the new address. Tried in the rehearsal by turning the rule back on for everybody.

## Tests

- Worker: the host is served and nothing else is; a path cannot leave `/dale/`; range, not-modified and missing files pass through; no cookie goes out; both origins accepted, others refused, on every path.
- Hand-over: both directions, no loop when storage is blocked or either side is empty, trips never replaced, the key never sent, a hash from another page ignored.
- Browser: the relative build served at `/` and at `/dale/`, every screen that loads a file.
- `check:real`: both addresses open, over https, at the same version.

**Checked before building:** GitHub's custom domain (above); Cloudflare Workers static assets (free and independent of GitHub, but every publish would need the Cloudflare token, which today only runs started for a deploy have: the next step if GitHub refuses); Cloudflare's own host rewrite rules (paid plans above ours). No new library.
