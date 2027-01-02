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

- Only `GET` and `HEAD` for that host, `http` goes to `https`, and no cookie or address of the rider is passed to GitHub. The headers for part of a file and for "not changed" go through, both ways, and the file is passed on as it streams. A forward from GitHub that names the old address is rewritten to the new one. Files under `assets/`, whose names change with their content, may stay in Cloudflare's cache; nothing else does, so a new version shows as soon as it does today. The Worker's own paths (`/v1/...`) are not served on this name.
- A bad deploy of the server would then also stop the page for someone opening Dale for the first time. Phones that have used Dale open their saved copy, live times are gone in that case anyway, and the way back below does not need the server.
- `wrangler deploy` leaves a route alone when its settings name none (read in wrangler's code, `routesOnly.length > 0`), so ordinary deploys do not touch it. After each deploy `check:real` opens both addresses.
- If GitHub ever refuses Cloudflare's machines, phones open their saved copy as they do in the tunnel, and the rule goes back on.

**The build uses relative paths** (`BASE: ./`), so the same files work at `/dale/` and at `/`. The manifest is relative already, and the maps already work out full addresses.

**The server answers both addresses.** One list in `worker/origins.ts` replaces the six places that name `https://jwchr.github.io`. Live before anything else changes; the old one stays for good.

**Saved trips.** A browser keeps them per address, so a page of the old address must hand them over. There is one way, asked for by the new address:
1. Opened in a browser for the first time, the new address first fetches `https://jwchr.github.io/dale/bring.html` before the app starts, with four seconds at most. Only when that answers well does it save a random number and go there (`location.replace`, the number after the `#`). Without signal, or with GitHub down, the app simply starts: the rider never lands on a browser error page. `bring.html` is a small page of its own, not the app, so a phone with an older saved Dale gets it too (its service worker has no saved copy of that page and fetches it).
2. `bring.html` returns at once to the new address, which is fixed in its code, with the trips and the same number after the `#`, which no server sees, and leaves nothing in the Back history. It changes and deletes nothing at the old address.
3. The new address takes them only with the number it wrote down, so no other page can plant anything, and nothing depends on what the browser says about the page before. It takes only keys on a fixed list (trips, settings, backup trips, trip history, the Penn guide's checklist, Charge filters), only text, 200 KB at most with the history dropped first, and never replaces what is already there, because a rider may have used the new address between two tries. The lists (trips, backup trips, trip history) are joined: what came is added to what is there, and with the same `id` the one there stays. Everything else is taken only where the new address has nothing. For that to be true of the settings, Dale stops writing its default ones at the first start (`App.tsx`) and saves them once a rider changes one. It reads back what it saved, and only then clears the `#` and marks the move done. What the phone could not keep stays after the `#`, so the next load of that page tries again.
4. If the check fails, the next opening asks again. A trip to `bring.html` that brings nothing back is tried three times at most. Where nothing can be saved it does not ask at all, so the two addresses cannot send a rider round in circles.

Never sent: the Charge sign-in key (one tap signs in again), the own photo, stop alerts, the clock check, and the home saved for Get me to New York: what is sent can stay in the browser's history, where no one's home belongs.

**The old address** stays a working Dale. Once the switch is on (`VITE_OWN_ADDRESS`) it sends a browser tab on to the new address if a small file there answers well within three seconds; without signal it opens as today. A forward counts as no answer (`redirect: 'error'`), so with the old rule back on, a phone that still holds this version stays where it is instead of going round in circles. It never does that when Dale was opened from a home screen icon (`display-mode: standalone`, or `navigator.standalone` on iPhone), on either kind of phone: an icon belongs to its address, and would show the new one inside a browser bar. So the icons people have keep working as they are, with their trips and stop alerts, for as long as they like. Nor while a ride is locked there: the lock and its stop alerts stay with it.

**A new icon.** On Android it shares the browser's storage, so the trips are there. On iPhone it starts empty: measured Dec 31, 2026 in the simulator (iOS 27.2), an icon added from Safari gets neither the page's storage nor its cookies. The steps for that phone say to keep the old icon, or to pick the trips again in a new one.

**Charge sign-in.** Google's sign-in comes back through Dale Drive to the old address, where the phone's secret for the new one is not. Dale Drive needs to accept the new address as a second fixed way back, and to be live with it before the switch.

## Order

1. This plan reviewed.
2. The code, with two outside reviews: relative build, both addresses, the hand-over, the served name. The app at the new address asks for trips only there, so it can ship early. Published and deployed; nothing changes for riders, and the old address is checked live.
3. Dale Drive's second way back is live.
4. Rehearsal: the route is added, and the Cloudflare rule leaves out only the builder's own network, so the whole list below is walked at the real address, icons included, while everyone else is still forwarded. The network's address is written nowhere in this repository. (Walked Jan 2, 2027, with a one-time cookie only the builder's test browser held instead of its network: the same effect, and nothing about the network typed anywhere. Not walked, then or at step 5: a full Google sign-in on the Charge tab and a typed price, stop alerts asked for again, and icons on the two real phones; an icon was only imitated in a test browser. Those stay open on the status page.)
5. Quiet hour, Jeff told first: the rule is turned off, the list is walked again, then `VITE_OWN_ADDRESS` is set and the site published, so the old address starts sending phones on.
6. Told: Jeff with the phone steps, the Control Center (family dashboard tile), Dale Drive.

**Checked at steps 4 and 5:** schedule and live buses, map and air photos, trips carried over from a phone with an older saved Dale and from an up-to-date one, location, Charge sign-in and a typed price, stop alerts asked for again, offline start, app update after a publish, Android Chrome and iPhone Safari, http, an unknown path.

**Way back:** turn the forward rule on again, and unset `VITE_OWN_ADDRESS` and publish. The old address still has every trip saved before the move; ones added after it are kept at the new address and are there again when it returns, but would not show at the old one meanwhile. So the rule goes back on only when the new address does not work, and a fix comes the same day. Tried in the rehearsal by turning the rule back on for everybody. The rule stays a 302: a permanent one would be remembered by phones.

## Tests

- Worker: the host is served and nothing else is; a path cannot leave `/dale/`; range, not-modified and missing files pass through; a forward that names the old address comes back naming the new one; no cookie goes out; both origins accepted, others refused, on every path.
- Hand-over: the app starts when `bring.html` is blocked, slow or missing, and a second opening then brings the trips and settings; a trip saved and a setting changed between the two are kept beside what came; the old address stays put when the new one forwards back to it; no loop when storage is blocked or either side is empty; nothing replaced; the sign-in key never sent; a wrong or missing number ignored; too much history left behind and the trips kept; an icon never sent on.
- Browser: the relative build served at `/` and at `/dale/`, every screen that loads a file.
- `check:real`: both addresses open, over https, at the same version.

**Checked before building:** GitHub's custom domain (above); Cloudflare Workers static assets (free, apart from both GitHub and `dale-live`, and Neon's pick; but every publish would need a Cloudflare token, which today only deploy runs have: the next step if GitHub refuses or the shared server proves a problem); Cloudflare's own host rewrite rules (paid plans above ours). No new library.
