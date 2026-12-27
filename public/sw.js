// Dale service worker, built for the Lincoln Tunnel and terminal basements.
// - The page and the schedule JSON are fetched fresh (cache: 'no-cache'), so the browser's copy of an old page
//   (GitHub Pages sends max-age=600) is not run against newer data after a deploy.
// - When a page is saved, navigation gives the complete network page PAGE_GRACE_MS before using the saved
//   copy. First visits and other network-first requests still use NETWORK_TIMEOUT_MS. Failures and server
//   errors fall back to a saved copy. `x-arriba-from-cache: 1` marks that answer, and `x-arriba-saved-at`
//   (ms since epoch) says when it was saved. Older copies carry only the server's `Date` header. The network
//   request is kept alive with waitUntil to refresh the saved copy, unless the page cancels it.
// - Vite's hashed /assets/ files never change, so their saved copy is used first.
// - Pages are saved under one address without the query string, so `?now=` and `?demo` share the newest page.
// - Install saves the page, its assets and the schedule, so the app works offline after the first visit.
// - A newer page (after a deploy) replaces the saved one only once every file it names is saved too, so the
//   saved page can always start. If those files do not arrive in time, the saved page is used.
// - Small lazy files (rarely opened screens, the sign font) are saved at install; on activate, files the new
//   build still uses are carried over from the old build's cache (the map code, photos already seen).
// - A waiting new worker takes over when a page sends `dale-activate` (src/data/appUpdate.ts picks the moment).
// - The map file (/map/*.pmtiles) is read in byte ranges: each range is saved on its own, so map areas the
//   rider has already looked at work offline. Map fonts and icons use the saved copy first.
//   The opening-scene mascots are hashed /assets/ files, saved only once a scene has shown them.
// tests/unit/sw.test.ts runs this file against stand-in fetch and caches.
const BASE = new URL('./', self.location.href);
const CACHE_PREFIX = `arriba-build:${BASE.pathname}:`;
const CACHE = CACHE_PREFIX + '__DALE_SW_BUILD__'; // Replaced by Vite on each production build.
const MAP_CACHE = `arriba-map:${BASE.pathname}`;
const LEGACY_CACHE = 'arriba-v1';
const NETWORK_TIMEOUT_MS = 4000;
const PAGE_GRACE_MS = 800;
// Dale's address until it moved (D128). GitHub answers it with a redirect once the new address is in use.
const OLD_HOST = 'jwchr.github.io';
const NEW_ADDRESS = 'https://dale.jeffchristman.com/';
// Written by the build (vite.config.ts): every file in assets/, and the small ones worth saving at install.
const BUILD_FILES = [/*__DALE_SW_FILES__*/];
const BUILD_SMALL = [/*__DALE_SW_SMALL__*/];

self.addEventListener('install', (e) => {
  // Let open pages finish using the old worker and its lazy assets before retiring its cache.
  e.waitUntil(precache().catch(async (error) => {
    await caches.delete(CACHE);
    throw error;
  }));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await retireOldCaches().catch(() => { /* Keep the legacy copy if migration fails. */ });
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'dale-activate') e.waitUntil(self.skipWaiting());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // A page fetched by the app itself (the update check compares it) goes straight to the network and is never
  // saved: saving it under the page's address without its files is how a deploy left a blank app offline.
  if (req.mode !== 'navigate' && /(\/|\.html)$/.test(url.pathname)) return;
  const { response, done } = url.pathname.endsWith('.pmtiles') ? rangeSaved(req, url)
    : isMap(url) ? savedFirst(req, MAP_CACHE)
    : /\/assets\//.test(url.pathname) ? savedFirst(req, CACHE)
    : req.mode === 'navigate' ? pageFirst(req, url) : networkFirst(req, url);
  e.respondWith(response);
  e.waitUntil(done);
});

/** Cache key: pages without their query string, everything else as requested. */
function keyFor(req, url) {
  return req.mode === 'navigate' ? url.origin + url.pathname : req.url;
}

async function save(cache, key, res) {
  const headers = new Headers(res.headers);
  headers.set('x-arriba-saved-at', String(Date.now()));
  const copy = new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers });
  await cache.put(key, copy);
}

/** The network answer, and a promise that settles once a good answer is saved. */
function fetchAndSave(req, key, init, cacheName = CACHE) {
  const response = fetch(req, init);
  const done = response.then(async (res) => {
    if (res.ok) {
      const copy = res.clone();
      await save(await caches.open(cacheName), key, copy);
    }
  }).catch(() => {});
  return { response, done };
}

/** The files under assets/ that a page names. */
function assetsOf(html, page) {
  return [...new Set(html.match(/[^"'\s()]*assets\/[^"'\s()]+/g) || [])].map((p) => new URL(p, page).href);
}

async function saveFile(cache, u) {
  const r = await fetch(u, { cache: 'no-cache' });
  if (!r.ok) throw new Error('Offline file could not be saved');
  await save(cache, u, r);
}

async function precache() {
  const page = BASE.href;
  const res = await fetch(page, { cache: 'no-cache' });
  if (!res.ok) throw new Error('Offline page could not be saved');
  const assets = assetsOf(await res.clone().text(), page);
  if (!assets.length) throw new Error('Offline page assets were missing');
  const cache = await caches.open(CACHE);
  const small = BUILD_SMALL.map((p) => new URL(p, page).href);
  await Promise.all([...new Set([new URL('data/corridor.json', page).href, ...assets, ...small])].map((u) => saveFile(cache, u)));
  await save(cache, page, res);
}

const isMap = url => url.origin === BASE.origin && url.pathname.startsWith(BASE.pathname + 'map/');
/** True for this copy's own files: its page, top-level files and its assets, data and map folders, never a nested copy. */
const isOwn = (url) => {
  if (url.origin !== BASE.origin || !url.pathname.startsWith(BASE.pathname)) return false;
  const rest = url.pathname.slice(BASE.pathname.length);
  return !rest.includes('/') || /^(assets|data|map)\//.test(rest);
};

async function retireOldCaches() {
  const names = await caches.keys();
  if (names.includes(LEGACY_CACHE)) {
    // The old shared cache also holds the other Dale copy on this site (/dale/ and /dale/ny-now-test/), which
    // may still be running an older worker: move and remove only this copy's entries, and drop the cache once empty.
    // Map pieces the rider already opened should still work after the first cache migration.
    const legacy = await caches.open(LEGACY_CACHE), map = await caches.open(MAP_CACHE);
    for (const key of await legacy.keys()) {
      const url = new URL(typeof key === 'string' ? key : key.url);
      if (!isOwn(url)) continue;
      if (isMap(url) && !(await map.match(key))) {
        const hit = await legacy.match(key);
        if (hit) await map.put(key, hit);
      }
      await legacy.delete(key);
    }
    if (!(await legacy.keys()).length) await caches.delete(LEGACY_CACHE);
  }
  const old = names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE);
  await carryOver(old).catch(() => { /* Carried files are a saving, not a need: they load again when used. */ });
  await Promise.all(old.map(name => caches.delete(name)));
}

/** Hashed files never change, so one this build still uses is moved from the old build's cache, not fetched again. */
async function carryOver(old) {
  const wanted = new Set(BUILD_FILES.map((p) => new URL(p, BASE).href));
  if (!wanted.size) return;
  const cache = await caches.open(CACHE);
  for (const name of old) {
    const from = await caches.open(name);
    for (const key of await from.keys()) {
      const url = typeof key === 'string' ? key : key.url;
      if (!wanted.has(url) || await cache.match(url, { ignoreVary: true })) continue;
      const hit = await from.match(key);
      if (hit) await cache.put(url, hit);
    }
  }
}

async function savedMap(key) {
  return (await caches.match(key, { cacheName: MAP_CACHE }))
    ?? caches.match(key, { cacheName: LEGACY_CACHE });
}

function savedFirst(req, cacheName) {
  // A file is saved by URL alone. ignoreVary: the page asks for its script with `crossorigin`, and on a host
  // that answers `Vary: Origin` that request would otherwise never match the saved copy (blank app offline).
  const cached = cacheName === MAP_CACHE ? savedMap(req) : caches.match(req, { cacheName, ignoreVary: true });
  const result = cached.then((hit) => {
    if (hit) return { res: hit, done: undefined };
    const net = fetchAndSave(req, req.url, undefined, cacheName);
    return net.response.then((res) => ({ res, done: net.done }));
  });
  return { response: result.then((r) => r.res), done: result.then((r) => r.done, () => {}) };
}

/** One saved copy per byte range of the map file (the file name carries its build date, so it never changes). */
function rangeSaved(req, url) {
  const range = (req.headers && req.headers.get && req.headers.get('range')) || '';
  // A query parameter, not a #fragment: the Cache API ignores fragments when matching.
  const key = `${url.origin}${url.pathname}?dale-range=${encodeURIComponent(range)}`;
  const result = savedMap(key).then(async (hit) => {
    if (hit) return { res: await asPartial(hit), done: undefined };
    const res = await fetch(req);
    // The Cache API cannot hold a 206; keep the bytes as a 200 with the range it covered. A whole-file
    // answer (no range, or a server that ignored it) is not kept: the map file is 19 MB.
    const small = res.status === 200 && Number(res.headers.get('content-length') || Infinity) <= MAX_WHOLE_BYTES;
    const done = (res.status === 206 || small) ? (async () => {
      const headers = new Headers({ 'content-type': res.headers.get('content-type') || 'application/octet-stream' });
      const cr = res.headers.get('content-range');
      if (cr) headers.set('x-dale-content-range', cr);
      const cache = await caches.open(MAP_CACHE);
      await cache.put(key, new Response(await res.clone().blob(), { status: 200, headers }));
      await dropOtherMapFiles(cache, url.pathname);
    })().catch(() => {}) : undefined;
    return { res, done };
  });
  return { response: result.then((r) => r.res), done: result.then((r) => r.done, () => {}) };
}

const MAX_WHOLE_BYTES = 1_000_000;
let mapFileInUse = '';
/** Once a map file is in use, pieces saved from an older one (an earlier dated build) are dropped. */
async function dropOtherMapFiles(cache, pathname) {
  if (mapFileInUse === pathname || !cache.keys) return;
  mapFileInUse = pathname;
  for (const k of await cache.keys()) {
    const u = new URL(typeof k === 'string' ? k : k.url);
    if (u.pathname.endsWith('.pmtiles') && u.pathname !== pathname) await cache.delete(k);
  }
}

async function asPartial(hit) {
  const cr = hit.headers.get('x-dale-content-range');
  const body = await hit.blob();
  if (!cr) return new Response(body, { status: 200, headers: { 'content-type': hit.headers.get('content-type') || 'application/octet-stream' } });
  return new Response(body, { status: 206, headers: { 'content-type': hit.headers.get('content-type') || 'application/octet-stream', 'content-range': cr, 'content-length': String(body.size) } });
}

async function markSaved(hit) {
  const headers = new Headers(hit.headers);
  headers.set('x-arriba-from-cache', '1');
  return new Response(await hit.blob(), { status: hit.status, statusText: hit.statusText, headers });
}

/**
 * The page. The network's copy is used, and replaces the saved one, only when every file it names is saved
 * too (fetched here if missing). Give it PAGE_GRACE_MS when a saved page can already start, then let the
 * newer page take its place in the cache once all its files have arrived. Without this, a deploy
 * followed by an open on weak signal saved a page whose script was never saved: a blank app, online or off.
 */
function pageFirst(req, url) {
  const key = keyFor(req, url);
  const page = fetch(req, { cache: 'no-cache' });
  const complete = page.then(async (res) => {
    if (res.type === 'opaqueredirect' && url.hostname === OLD_HOST) return movePage();
    if (!res.ok) return res;
    const copy = res.clone();
    const cache = await caches.open(CACHE);
    const missing = [];
    const assets = assetsOf(await res.clone().text(), req.url);
    // A page naming none of the app's files is not Dale (a Wi-Fi sign-in page, say): never save it over Dale.
    if (!assets.length) throw new Error('Page names no app files');
    for (const u of assets) if (!(await cache.match(u, { ignoreVary: true }))) missing.push(u);
    await Promise.all(missing.map((u) => saveFile(cache, u)));
    await save(cache, key, copy);
    return res;
  });
  complete.catch(() => {}); // a failure after the saved copy was used is not an error
  page.catch(() => {});
  const savedPage = async () => (await caches.match(key, { cacheName: CACHE }))
    || caches.match(req, { cacheName: CACHE, ignoreSearch: true, ignoreVary: true });
  const response = (async () => {
    let timer, graceTimer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(resolve, NETWORK_TIMEOUT_MS, 'timeout'); });
    const saved = savedPage().catch(() => undefined);
    const grace = new Promise((resolve) => { graceTimer = setTimeout(resolve, PAGE_GRACE_MS); }).then(async () => {
      const hit = await saved;
      return hit ? { hit } : timedOut;
    });
    let first;
    try {
      first = await Promise.race([complete, grace, timedOut]);
    } catch {
      first = 'failed';
    } finally {
      clearTimeout(timer);
      clearTimeout(graceTimer);
    }
    if (typeof first === 'object' && 'hit' in first) return markSaved(first.hit);
    // 404 passes through (never saved); server errors fall back.
    if (first instanceof Response && first.status < 500) return first;
    const hit = await savedPage();
    if (hit) return markSaved(hit);
    // Nothing saved yet (first visit): the network's page is the only one there is.
    return first instanceof Response ? first : page;
  })();
  return { response, done: complete.then(() => {}, () => {}) };
}

/**
 * Opens the new address with this phone's saved trips and settings, which a browser keeps per address
 * (src/data/addressMove.ts saves them there). They travel after the #, which is never sent to a server.
 * Not sent: the stop-alert registration and the clock check, which belong to this address.
 */
function movePage() {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Dale</title>
<p>Dale moved to <a href="${NEW_ADDRESS}">dale.jeffchristman.com</a>.</p>
<script>
var data = {};
try {
  for (var i = 0; i < localStorage.length; i++) {
    var key = localStorage.key(i);
    if (/^(arriba|dale)\\./.test(key) && !/^arriba\\.(rideAlerts|serverClock|probe)/.test(key)) data[key] = localStorage.getItem(key);
  }
} catch (error) { data = {}; }
location.replace('${NEW_ADDRESS}' + location.search + '#dale-move=' + encodeURIComponent(JSON.stringify(data)));
</script></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

function networkFirst(req, url) {
  const fresh = /\.(json|html)$/.test(url.pathname);
  const key = keyFor(req, url);
  const net = fetchAndSave(req, key, fresh ? { cache: 'no-cache' } : undefined);
  net.response.catch(() => {}); // a failure after the saved copy was used is not an error
  const response = (async () => {
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(resolve, NETWORK_TIMEOUT_MS, 'timeout'); });
    let first;
    try {
      first = await Promise.race([net.response, timedOut]);
    } catch {
      first = 'failed';
    } finally {
      clearTimeout(timer);
    }
    // 404 passes through (the app treats a missing dataset as "no data published"); server errors fall back.
    if (first instanceof Response && first.status < 500) return first;
    const hit = await caches.match(key, { cacheName: CACHE, ignoreVary: true });
    if (hit) return markSaved(hit);
    return first instanceof Response ? first : net.response;
  })();
  return { response, done: net.done };
}

// ---- Stop alerts while the phone is locked (#176 step C; docs/LOCKED_STOP_ALERTS.md, flow step 7) ----
// A push carries no data. The worker reads the ride record the app saved (IndexedDB `dale-ride-alerts`),
// checks it belongs to this browser's current push address, asks Dale's server for the ride's answer now,
// and shows it under one notification tag. Pushes are handled one at a time, and the record is read again,
// compared and updated in one readwrite transaction, so a slow or out-of-order answer never replaces or sounds
// over a newer stage, and a ride the page ended or replaced meanwhile is never written back. The record is read
// once more right before showing, so a ride ended or replaced by then is not shown or acknowledged. Only a stage that was saved here is acknowledged to the server; a stage or notice whose marker
// could not be saved is shown silently. Every request to Dale's server is bounded by RIDE_FETCH_TIMEOUT_MS.
// tests/unit/swRideAlerts.test.ts runs these handlers with stand-ins.
const RIDE_TAG = 'dale-ride-alert';
const RIDE_MAX_AGE_MS = 120000;
const RIDE_FETCH_TIMEOUT_MS = 20000;
const RIDE_ENDED_ANY = { title: 'Dale', body: 'Your Dale stop alert has ended. / Tu alerta de parada de Dale terminó.' };
const RIDE_CANT_CHECK_ANY = { title: 'Dale', body: 'Dale can’t check your bus right now. Open Dale. / Dale no puede revisar tu autobús ahora. Abre Dale.' };

/** Runs `act` on the ride store in one transaction; resolves with `out.value` once the transaction completes. */
function rideStore(mode, act) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('dale-ride-alerts', 1);
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains('ride')) open.result.createObjectStore('ride'); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      let tx;
      try { tx = db.transaction('ride', mode); } catch (error) { db.close(); reject(error); return; }
      const out = {};
      tx.oncomplete = () => { db.close(); resolve(out.value); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error('ride store')); };
      try { act(tx.objectStore('ride'), out, tx); } catch { try { tx.abort(); } catch { /* already finished */ } }
    };
  });
}

/**
 * Reads the record and, in the same readwrite transaction, writes what `change(record)` returns (nothing when it
 * returns undefined). The page cannot delete or replace the record between that read and that write.
 */
function rideUpdate(change) {
  return rideStore('readwrite', (store, out, tx) => {
    const get = store.get('current');
    get.onsuccess = () => {
      try {
        const next = change(get.result);
        if (next) store.put(next, 'current');
      } catch { try { tx.abort(); } catch { /* already finished */ } }
    };
  });
}

/** Everything the push handler touches outside itself; the unit test swaps these for stand-ins. */
const rideIo = {
  read: () => rideStore('readonly', (store, out) => { const get = store.get('current'); get.onsuccess = () => { out.value = get.result; }; }),
  update: (change) => rideUpdate(change),
  subscription: () => self.registration.pushManager.getSubscription(),
  fetch: (url, init) => fetch(url, init),
  show: (title, options) => self.registration.showNotification(title, options),
  now: () => Date.now(),
};

const isNote = (n) => !!n && typeof n.title === 'string' && typeof n.body === 'string';
function validRideRecord(r) {
  return !!r && typeof r === 'object' && typeof r.rideId === 'string' && /^[A-Za-z0-9_-]{22}$/.test(r.rideId)
    && typeof r.endpoint === 'string' && typeof r.apiBase === 'string' && /^https:\/\/dale-live\.[a-z0-9-]+\.workers\.dev$/.test(r.apiBase)
    && (r.lang === 'en' || r.lang === 'es') && typeof r.highestShown === 'number' && !!r.text && isNote(r.text.cantCheck) && isNote(r.text.ended);
}
const rideUrl = (r, suffix) => `${r.apiBase}/v1/ride-alerts/${encodeURIComponent(r.rideId)}${suffix}`;
const sameRide = (r, record) => validRideRecord(r) && r.rideId === record.rideId && r.endpoint === record.endpoint;

/**
 * One request to Dale's server and the reading of its answer, given up after RIDE_FETCH_TIMEOUT_MS (aborted,
 * and not waited for even if the request ignores the abort), so a stalled request never holds up later pushes.
 * Resolves with `read(response)`, or `fallback` after a failure or the timeout.
 */
async function rideFetch(io, url, init, read, fallback) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : undefined;
  let timer;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => { if (ctl) ctl.abort(); resolve(fallback); }, RIDE_FETCH_TIMEOUT_MS); });
  const answer = Promise.resolve().then(() => io.fetch(url, { ...init, signal: ctl && ctl.signal })).then(read).catch(() => fallback);
  try {
    return await Promise.race([answer, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** The server's answer now: `{ kind: 'answer', body }`, `{ kind: 'ended' }` (410/404) or `{ kind: 'failed' }`. */
function fetchRideLatest(io, record) {
  return rideFetch(io, rideUrl(record, '/latest'), { cache: 'no-store', credentials: 'omit' }, async (res) => {
    if (res.status === 410 || res.status === 404) return { kind: 'ended' };
    if (res.status !== 200) return { kind: 'failed' };
    return { kind: 'answer', body: await res.json() };
  }, { kind: 'failed' });
}

/**
 * What to show for an answer, given the ride record as it is now and the time of showing. Only a stage
 * higher than the highest already shown sounds and is saved; a repeated or lower one re-shows that highest
 * line silently. A position more than 2 minutes old by now (the fetch time counts) is "can't check" and is
 * not acknowledged, so the server pushes the current stage again.
 */
function ridePlan(record, answer, now) {
  const cantCheck = { note: record.text.cantCheck, silent: true };
  if (answer.kind === 'ended') return { note: record.text.ended, silent: true };
  if (answer.kind !== 'answer' || !answer.body || answer.body.v !== 1) return cantCheck;
  const b = answer.body;
  if (b.kind === 'service_change' && isNote(b)) {
    const note = { title: b.title, body: b.body };
    return record.noticeShown ? { note, silent: true, noticeAck: true } : { note, silent: false, save: { noticeShown: true }, noticeAck: true };
  }
  if (b.kind === 'uncertain' && isNote(b)) return { note: { title: b.title, body: b.body }, silent: true };
  if (b.kind === 'stage' && isNote(b) && typeof b.stage === 'string' && Number.isFinite(b.rank) && Number.isFinite(b.observedAt)) {
    if (!(now - b.observedAt <= RIDE_MAX_AGE_MS)) return cantCheck;
    const note = { title: b.title, body: b.body };
    if (b.rank > record.highestShown) return { note, silent: false, save: { highestShown: b.rank, shown: note }, ack: b.stage, observedAt: b.observedAt };
    return { note: isNote(record.shown) ? record.shown : note, silent: true, ack: b.stage, observedAt: b.observedAt };
  }
  return cantCheck;
}

function showRideNote(io, note, silent, lang) {
  const options = { body: note.body, tag: RIDE_TAG, renotify: !silent, silent, icon: new URL('icon-192.png', self.location.href).href };
  if (lang) options.lang = lang;
  if (!silent) options.vibrate = [200, 100, 200];
  return io.show(note.title, options);
}

function postRide(io, record, suffix, body) {
  return rideFetch(io, rideUrl(record, suffix), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit' },
    () => undefined, undefined);
}

async function handleRidePush(io, retried) {
  const record = await Promise.resolve().then(io.read).catch(() => undefined);
  const sub = await Promise.resolve().then(io.subscription).catch(() => null);
  if (!validRideRecord(record) || !sub || sub.endpoint !== record.endpoint) {
    // Not this browser's current ride: nothing about it is shown, and the server is asked to drop it.
    if (validRideRecord(record)) await rideFetch(io, rideUrl(record, ''), { method: 'DELETE', credentials: 'omit' }, () => undefined, undefined);
    return showRideNote(io, RIDE_ENDED_ANY, true);
  }
  const answer = await fetchRideLatest(io, record);
  // Re-read, decide and save in one readwrite transaction: if the page ended this ride or saved another one
  // meanwhile, nothing is written (the old ride is never restored) and the old ride's line is never shown.
  let current, plan;
  const stored = await Promise.resolve().then(() => io.update((r) => {
    current = r;
    if (!sameRide(r, record)) return undefined;
    plan = ridePlan(r, answer, io.now());
    return plan.save ? { ...r, ...plan.save } : undefined;
  })).then(() => true, () => false);
  if (!plan) {
    // The record could not be read: nothing was checked against it, so nothing is claimed.
    if (!stored) return showRideNote(io, record.text.cantCheck, true, record.lang);
    if (validRideRecord(current) && !retried) return handleRidePush(io, true);
    return showRideNote(io, RIDE_ENDED_ANY, true);
  }
  // The bus position must still be under 2 minutes old now that the write is done (its time counts). This is
  // checked first: a stale position shows only "can't check", whether the marker was saved or not.
  const staleNow = () => plan.observedAt !== undefined && !(io.now() - plan.observedAt <= RIDE_MAX_AGE_MS);
  const stale = staleNow();
  // A marker that was saved but whose line is not shown is put back (unless something else changed it since), and
  // nothing is acknowledged. Every saved marker is put back (the stage and the service-change notice alike), so a
  // stage or notice can still sound once a fresh answer arrives. A failed put-back is tried once more.
  const putBack = async () => {
    if (!stored || !plan.save) return;
    const before = current, saved = plan.save;
    const markers = ['highestShown', 'noticeShown'].filter((k) => k in saved);
    const restore = () => Promise.resolve().then(() => io.update((r) => {
      if (!sameRide(r, record) || !markers.every((k) => r[k] === saved[k])) return undefined;
      const back = {};
      for (const k of Object.keys(saved)) back[k] = before[k];
      return { ...r, ...back };
    })).then(() => true, () => false);
    if (!(await restore())) await restore();
  };
  if (stale) await putBack();
  // Read the record once more just before showing: if the page ended or replaced this ride after the transaction,
  // nothing about it is shown or acknowledged (as with no matching record). If it cannot be read, nothing is claimed.
  const still = await Promise.resolve().then(io.read).then((r) => sameRide(r, record), () => undefined);
  if (still === false) return showRideNote(io, RIDE_ENDED_ANY, true);
  // The position's age is checked again after that read, which also takes time.
  if (stale || still === undefined || staleNow()) {
    if (!stale) await putBack();
    return showRideNote(io, current.text.cantCheck, true, current.lang);
  }
  // A new stage or notice whose marker could not be saved is shown silently and not acknowledged, so it can
  // never sound twice; the server pushes it again.
  if (!stored) return showRideNote(io, plan.note, true, current.lang);
  await showRideNote(io, plan.note, plan.silent, current.lang);
  if (plan.ack) await postRide(io, current, '/ack', { stage: plan.ack });
  if (plan.noticeAck) await postRide(io, current, '/notice-ack', {});
}

let ridePushChain = Promise.resolve();
self.addEventListener('push', (e) => {
  const run = ridePushChain.then(() => handleRidePush(rideIo, false))
    .catch(() => showRideNote(rideIo, RIDE_CANT_CHECK_ANY, true).catch(() => {}));
  ridePushChain = run.catch(() => {});
  e.waitUntil(run);
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(openDale());
});

async function openDale() {
  const base = new URL('./', self.location.href).href;
  const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => c.url.startsWith(base));
  if (open && open.focus) return open.focus();
  return self.clients.openWindow(base);
}
