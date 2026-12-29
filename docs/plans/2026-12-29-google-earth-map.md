# Plan: the live map in Google's photorealistic 3D, up close (Dec 29, 2026)

Jeff picked this look on Dec 29, 2026 (D138) from pictures of three: today's drawn map, New Jersey's free 2020 air photos, and Google Earth.

## What he sees
- The statewide and North Jersey map stays as it is. Tapping a bus to follow it opens Google's 3D scene of the real streets.
- The bus is its real size (about 13.7 by 2.6 by 3.5 m) next to the houses, never shorter than about 24 px on screen. No circle on
  the bus: its route number is on a sign floating above it, on a thin stem.
- A bus still moves only as D114, D118 and D134 allow: Dale's estimate between reports, gray and still when it stops reporting.
- Signed out, offline, over the month's limit, or if Google fails: the same view over the free New Jersey photo map
  (credit "NJ Office of GIS, 2020"). The drawn map stays underneath as the last resort. No error box, only that view.
- Signing in is the Google sign-in the Charge tab already has (D137). No second account and no new setting.

## Cost and the limit
Google's pricing pages, read Dec 29, 2026: only the first ("root") request of a session is billed, one covers about three hours, 1,000 a month are
free, then $6 per 1,000. Dale never makes request 1,001:
1. The Worker counts each root request in its Durable Object **before** sending it, over the last 31 days and a minute, so it holds wherever Google's
   month begins, and refuses the next one at 1,000. A count that cannot be read or saved is a refusal. A failed request stays counted.
2. At most 32 a day, the same as the limit set on Google's side, so one bad day cannot use up the month, and one open root request per signed-in person at a time.
3. A session is used again for as long as Google allows, so reopening the map within it costs nothing.
4. In Google's console: the key works for the Map Tiles API only, and the daily quota is lowered to 32 root requests (done Dec 29,
   2026), with a budget alert to Jeff. These are the second lock, not the first.

## The key never reaches a phone
Google's tiles need the key on **every** request, not only the first, so handing the phone a session is not enough. The Worker therefore passes every
tile through and adds the key itself; Google's own pages name a proxy server as a way to route client requests.
- The key is a Cloudflare secret that Jeff sets. It is never in the page, in an answer, in a log or in an error message.
- `POST /v1/earth/root` with the sign-in key in its body opens a scene: it answers Google's root and a pass, signed by the Worker, for the tiles.
  The sign-in key is never in an address, and a header would cost the phone a second request for every tile.
- `GET /v1/earth/tile/<path>?session=&pass=`: only with a good pass, only to `tile.googleapis.com`, only the exact shape of a tile's
  address, only GET. Anything else is refused before Google is asked. No redirect is followed.
- The billed address, `/v1/3dtiles/root.json`, does not have that shape in any spelling, and an address with a `%` in it is refused, so the
  counted root endpoint is the only way to it.
- Dale Drive's Worker says whether a sign-in key is good, asked every time a scene opens, so signing out stops new scenes at once. A pass lasts as
  long as Google's session, three hours, and opens nothing but tiles, which cost nothing.
- Google's `Cache-Control` is passed on unchanged. The Worker stores no tile and fetches none ahead: Google's terms forbid both.
- Each person has a limit on tiles per minute, under Google's 12,000 a minute for the whole project. Its first value is a guess; step 2's measurement replaces it.

## Drawing it
- [3DTilesRendererJS](https://github.com/NASA-AMMOS/3DTilesRendererJS) (Apache 2.0) on three.js (MIT). Its `fetchData` hook lets every tile go through the Worker.
  It loads only when the scene is opened, never with the first screen.
- Always on screen, as Google requires: its logo and the tiles' own copyright line, joined and sorted, never covered by Dale's buttons.
- Dale's shapes (bus, sign, route line) come from NJ Transit's data, never traced from Google's scene.

## Steps
1. **Worker**: the two endpoints, counter, limits and tests, built and reviewed with a made-up key and a stand-in for Google. Risky (a
   secret and money): two outside reviews. The real key is set only once this is live, so no request with it is ever uncounted.
2. **Try it** behind a build switch, through that Worker: size of the download, frames a second at phone speed, tiles and megabytes per
   follow, root requests per opening, battery-friendly limits. Stop and tell Jeff if a phone cannot run it smoothly.
3. **The scene**: bus, sign, follow camera, photo fallback, credits; screenshots reviewed by a fresh helper; pictures to Jeff.
4. Live, then check the counter against Google's own usage page the next day.

## Tests that must fail on a planted mistake
- Request 1,000 goes out and 1,001 never does, also with two at the same moment and after a restart; one from 31 days ago no longer counts.
- No key, a wrong key, a signed-out key, or a pass that is made up or over: no request to Google. Another host, a path outside 3D tiles or an encoded `..` is refused.
- The tile endpoint refuses the root address in every spelling: plain, encoded, doubled slashes, `..`, upper case, with a session.
- The key is in no answer, redirect, header or error, including when Google itself fails with the key in its message.
- Tiles are not stored. Google's cache rules arrive unchanged.
- The credits stay visible at 390 px with enlarged text. The view falls back to the photo map in every refused case.

## Not settled by Google's pages
Whether a public site that shows live buses needs anything more from Google (its pages allow drawing one's own 3D objects on the tiles and
say nothing about vehicles), and whether the console takes a lower daily quota. Both are looked at when the account exists, before the real key is used.

## Checked before building
- [CesiumJS](https://cesium.com/platform/cesiumjs/) (Apache 2.0, maintained): named by Google, but a much larger download; kept as the way back if step 2 fails.
- [deck.gl](https://deck.gl) Tile3DLayer (MIT, maintained): named by Google, 8.9.13 or newer; draws over the drawn map, so compared in step 2.
- MapLibre alone cannot draw 3D tiles.
- 3DTilesRendererJS (Apache 2.0, maintained by NASA AMMOS): picked first; it has Google support built in and lets the Worker carry each tile.
