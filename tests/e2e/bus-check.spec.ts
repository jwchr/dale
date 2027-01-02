import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { liveDataset, NOW } from '../helpers/liveBus';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import { distanceM } from '../../src/domain/direction';
import { BUCKET_COUNT, summarize, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import type { DepartureRequest } from '../../src/domain/liveDepartures';
import { strings } from '../../src/ui/i18n';
import type { RouteGeometry } from '../../src/domain/routeDistance';
// Bus check (mock-up v2): alive heart, road distance and speed from official GPS, and the quiet state.
// Synthetic fixture only; no recorded feed responses.
test.use({ serviceWorkers: 'block' });
const API = 'https://dale-live.test.workers.dev', SHA = 'c'.repeat(64), VERSION = SHA.slice(0, 12);
const ds = structuredClone(liveDataset); ds.meta.feedVersion = VERSION;
const a = ds.stops.find(s => s.id === '1')!, b = ds.stops.find(s => s.id === '2')!, c = ds.stops.find(s => s.id === '3')!;
const coord = (s: typeof a) => ({ lat: s.lat!, lon: s.lon! });
const ab = distanceM(coord(a), coord(b)), bc = distanceM(coord(b), coord(c));
const geometry: RouteGeometry = { v: 1, feedVersion: VERSION, sourceSHA256: SHA,
  shapes: { test: { points: [[a.lat!, a.lon!, 0], [b.lat!, b.lon!, ab], [c.lat!, c.lon!, ab + bc]] } },
  trips: { T1: { shapeId: 'test', stopIds: ['1', '2', '3'], stopMeters: [0, ab, ab + bc] } } };
const favorite = { id: 'bus-check-test', label: 'My commute', fromStopId: '2', toStopId: '3', routeIds: ['10'] };
const at = (f: number) => ({ lat: a.lat! + (b.lat! - a.lat!) * f, lon: a.lon! + (b.lon! - a.lon!) * f });

async function setup(page: Page, lang: 'en' | 'es', opts: { noGeometry?: boolean; fromStopId?: string; now?: number; full?: boolean; onConfidence?: (url: string) => void; confidence?: (q: URLSearchParams) => unknown } = {}) {
  let lockReads = 0, departureReads = 0;
  const state = { lockReads: () => lockReads, departureReads: () => departureReads, lockVehicleId: 'bus-A', now: opts.now ?? NOW, observedAt: NOW - 12000, departIn: 4 * 60_000 + 20_000, vehicleId: 'bus-A', gps: true, full: !!opts.full, timeOnly: false, conflict: false, destinationSkipped: false, ...at(0.4) };
  await page.clock.install({ time: state.now });
  await page.addInitScript(({ favorite, lang }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([favorite]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
  }, { favorite: opts.fromStopId ? { ...favorite, fromStopId: opts.fromStopId } : favorite, lang });
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: ds }));
  await page.route(API + '/v1/geometry?**', r => opts.noGeometry ? r.abort('failed') : r.fulfill({ json: geometry }));
  // The lock panel's own feed: the locked bus is bus-A.
  await page.route(API + '/v1/live?**', r => { lockReads++; return r.fulfill({ json: { v: 1, source: LIVE_SOURCE, feedVersion: VERSION, tripInstanceId: 'T1@20261104', receivedAt: state.now,
    vehicles: { state: 'ok', timestamp: state.now - 10000 }, updates: { state: 'ok', timestamp: state.now - 10000 },
    observations: [{ tripInstanceId: 'T1@20261104', vehicleId: state.lockVehicleId, observedAt: state.now - 15000, ...at(0.4) }],
    updatedAt: state.now - 20000, predictions: [], skippedStops: [] } }); });
  await page.route(API + '/v1/arrival-confidence?**', r => { opts.onConfidence?.(r.request().url()); return opts.confidence ? r.fulfill({ json: opts.confidence(new URL(r.request().url()).searchParams) }) : r.abort('failed'); });
  await page.route(API + '/v1/departures?**', r => {
    departureReads++;
    const queries = JSON.parse(new URL(r.request().url()).searchParams.get('q')!) as DepartureRequest[];
    const updatedAt = state.now - 10000;
    const items = queries.map(query => query.tripId === 'T1' && query.serviceDate === '20261104' ? { query, updatedAt,
      departure: { stopIndex: 1, at: state.now + state.departIn, observedAt: updatedAt, kind: 'departure' },
      ...(state.destinationSkipped ? { destinationSkipped: true } : {}),
      ...(state.timeOnly ? { gpsObservedAt: state.observedAt } : {}),
      ...(state.conflict ? { gpsObservedAt: state.observedAt, gpsProblem: 'ambiguous' } : {}),
      ...(state.gps ? { gps: { tripInstanceId: 'T1@20261104', vehicleId: state.vehicleId, observedAt: state.observedAt, lat: state.lat, lon: state.lon, ...(state.full && { load: 'full' }) }, gpsObservedAt: state.observedAt } : {}) } : { query });
    return r.fulfill({ json: { v: 1, source: LIVE_SOURCE, feedVersion: VERSION, receivedAt: state.now,
      vehicles: { state: 'ok', timestamp: state.now - 10000 }, updates: { state: 'ok', timestamp: state.now - 10000 }, items } });
  });
  await page.goto('/?live=1');
  const row = page.locator('.deps li[data-trip-instance="T1@20261104"]');
  await expect(row).toBeVisible();
  await expect(row.locator('.load-full')).toHaveText(opts.full ? [strings[lang].live.rows.full] : []);
  // The badge gives the GPS report's own source and age, unless the road-miles line already does (Codex, #579).
  // The page's clock keeps running while it loads, so on a slow machine the age can be a few seconds more.
  const age = Math.round((state.now - state.observedAt) / 1000);
  const sources = Array.from({ length: 6 }, (_, extra) => strings[lang].live.rows.fullSource(age + extra));
  await expect(row.locator('.load-source')).toHaveText(opts.full && opts.noGeometry ? [new RegExp(`^(${sources.join('|')})$`)] : []);
  if (opts.full) await row.screenshot({ path: `test-results/row-full-${lang}${opts.noGeometry ? '-aged' : ''}.png` });
  await row.getByRole('button').first().click();
  return state;
}

async function advanceGps(page: Page, state: Awaited<ReturnType<typeof setup>>, fraction: number) {
  state.now += 60_000; state.observedAt += 60_000; Object.assign(state, at(fraction));
  const poll = page.waitForResponse(r => r.url().includes('/v1/departures?'));
  await page.clock.fastForward(60_000);
  await poll;
}

for (const lang of ['en', 'es'] as const) test(`bus check shows Dale's labeled estimate and top speed after moving fixes (${lang})`, async ({ page }) => {
  const en = lang === 'en';
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, lang), check = page.locator('.bus-check'), hero = check.locator('.bus-check-hero');
  const prediction = en ? /Time from NJ Transit's prediction/ : /Hora del pronóstico de NJ Transit/;
  const estimate = hero.getByText(en ? /^Dale!'s estimate:/ : /^Estimación de Dale!:/);
  const tiles = check.locator('.bus-check-speed > div'), top = tiles.last();
  await expect(hero.getByText(prediction)).toBeVisible();
  await expect(hero.locator('.bus-check-miles')).toBeVisible();
  await expect(tiles).toHaveCount(3);
  await expect(top).toHaveText(en ? 'Measuring…Top speed' : 'Midiendo…Velocidad máxima');
  // "Measuring…" stays one whole word in the narrowest tile.
  // Wider letters stand in for a phone whose font is wider than this computer's (it broke on GitHub's Linux font).
  for (const spacing of ['0px', '1.5px']) for (const width of [320, 360, 382, 383, 384, 390, 412]) {
    await page.setViewportSize({ width, height: 900 });
    await tiles.locator('.bus-check-measuring').evaluateAll((els, value) => els.forEach(el => { (el as HTMLElement).style.letterSpacing = value; }), spacing);
    expect(await tiles.locator('.bus-check-measuring').evaluateAll(els => els.map(el => el.getClientRects().length)), `${width}px, ${spacing}`).toEqual([1, 1, 1]);
    expect(await tiles.evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth)), `${width}px, ${spacing}: fits its tile`).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px, ${spacing}: fits the screen`).toBe(true);
  }
  await expect(estimate).toHaveCount(0);
  for (const fraction of [0.48, 0.56, 0.64, 0.72]) await advanceGps(page, state, fraction);
  await expect(top).toContainText(en ? 'Top speed, last 4 min' : 'Máxima, últimos 4 min');
  await expect(estimate).toHaveCount(0);
  await advanceGps(page, state, 0.8);
  // Traveling 0.4 of the segment in 5 minutes leaves 0.2, or 2:30 at that pace.
  // The last fix is stamped 7:24:48 AM and its place is 20 seconds older than its stamp, so 2:30 on from 7:24:28 is 7:26:58: 7:26 AM.
  await expect(estimate).toHaveText(en ? "Dale!'s estimate: about 2 min (7:26 AM), from its speed over the last 5 min"
    : 'Estimación de Dale!: unos 2 min (7:26 a. m.), según su velocidad en los últimos 5 min');
  await expect(hero.locator('.bus-check-note')).toHaveText([prediction, en ? /^Dale!'s estimate:/ : /^Estimación de Dale!:/]);
  await expect(hero.locator('.bus-check-big')).toHaveText(en ? '4 min away' : 'A 4 min');
  await expect(hero.getByRole('status')).not.toContainText(en ? "Dale!'s estimate" : 'Estimación de Dale!');
  await expect(tiles).toHaveCount(3);
  await expect(top).toContainText(en ? 'Top speed, last 5 min' : 'Máxima, últimos 5 min');
  await expect(top.locator('.bus-check-num')).toHaveText(/^\d+ mph/);
  const rows = await tiles.evaluateAll(els => els.map(el => el.getBoundingClientRect().top));
  expect(new Set(rows).size).toBe(1);
  expect((await new AxeBuilder({ page }).include('.bus-check').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  // A phone set to dark mode keeps the light look, so every color must stay readable on it.
  await page.emulateMedia({ colorScheme: 'dark' });
  expect((await new AxeBuilder({ page }).include('.bus-check').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await page.emulateMedia({ colorScheme: 'light' });
  await check.screenshot({ path: `test-results/bus-check-estimate-${lang}.png` });
  if (en) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await check.screenshot({ path: 'test-results/bus-check-estimate-desktop.png' });
  }
  await page.setViewportSize({ width: 320, height: 900 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await check.screenshot({ path: `test-results/bus-check-estimate-large-${lang}.png` });

  state.now += 4 * 60_000;
  await page.clock.fastForward(4 * 60_000);
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(estimate).toHaveCount(0);
  await expect(check.locator('.bus-check-speed')).toHaveAttribute('data-stale', 'true');
  await expect(tiles).toHaveCount(3);
  await expect(top).toContainText(en ? 'Top speed before GPS stopped, 5 min' : 'Máxima antes de perder el GPS, 5 min');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await check.screenshot({ path: `test-results/bus-check-estimate-quiet-large-${lang}.png` });
});

test("CodeRabbit #558: Dale's estimate goes away once GPS puts the bus past the stop, and the speeds stay", async ({ page }) => {
  const state = await setup(page, 'en'), check = page.locator('.bus-check');
  const estimate = check.getByText(/^Dale!'s estimate:/), tiles = check.locator('.bus-check-speed > div');
  await expect(check.locator('.bus-check-miles')).toBeVisible();
  for (const fraction of [0.48, 0.56, 0.64, 0.72, 0.8]) await advanceGps(page, state, fraction);
  await expect(estimate).toBeVisible();
  await advanceGps(page, state, 1.1);
  await expect(estimate).toHaveCount(0);
  await expect(check.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'true');
  await expect(tiles.last()).toContainText(/^\d+ mph/);
  // The newest report has no road distance, so the last speed is not "now" any more (Jan 1, 2027).
  await expect(check.locator('.bus-check-speed .bus-check-num').first()).toHaveText('Measuring…');
});

test("Dale's estimate goes away once NJ Transit's time for the stop has passed, even with fresh GPS short of it", async ({ page }) => {
  const state = await setup(page, 'en'), check = page.locator('.bus-check');
  const estimate = check.getByText(/^Dale!'s estimate:/);
  await expect(check.locator('.bus-check-miles')).toBeVisible();
  for (const fraction of [0.48, 0.56, 0.64, 0.72, 0.8]) await advanceGps(page, state, fraction);
  await expect(estimate).toBeVisible();
  state.departIn = -60_000;
  await advanceGps(page, state, 0.84);
  await expect(check.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'false');
  await expect(estimate).toHaveCount(0);
});

test("Dale's estimate and top speed reset when the reporting vehicle changes", async ({ page }) => {
  const state = await setup(page, 'en'), check = page.locator('.bus-check');
  const estimate = check.getByText(/^Dale!'s estimate:/), tiles = check.locator('.bus-check-speed > div');
  await expect(check.locator('.bus-check-miles')).toBeVisible();
  for (const fraction of [0.48, 0.56, 0.64, 0.72, 0.8]) await advanceGps(page, state, fraction);
  await expect(estimate).toBeVisible();
  await expect(tiles.last()).toContainText(/^\d+ mph/);
  state.vehicleId = 'bus-B';
  await advanceGps(page, state, 0.82);
  await expect(check.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'true');
  await expect(estimate).toHaveCount(0);
  await expect(tiles.last()).toHaveText('Measuring…Top speed');
  await advanceGps(page, state, 0.87);
  await expect(tiles.first()).toContainText(/^\d+ mph/);
  await expect(tiles.last()).toHaveText('Measuring…Top speed'); // one pair for the second vehicle
});

for (const lang of ['en', 'es'] as const) test(`bus check shows a live bus, its road distance and speed, then goes gray when GPS stops (${lang})`, async ({ page }) => {
  const en = lang === 'en';
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, lang), check = page.locator('.bus-check'), hero = check.locator('.bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  await expect(check.getByRole('img', { name: en ? 'Live: NJ Transit GPS is reporting' : 'En vivo: el GPS de NJ Transit está reportando' })).toBeVisible();
  await expect(hero.locator('.bus-check-big')).toHaveText(en ? '4 min away' : 'A 4 min');
  // Neon Dec02 a: the countdown names its source and age.
  await expect(hero).toContainText(en ? /Time from NJ Transit's prediction · \d+ seconds ago/ : /Hora del pronóstico de NJ Transit · hace \d+ segundos/);
  await expect(hero.locator('.bus-check-miles')).toHaveText(en ? /^\d+\.\d mi by road$/ : /^\d+\.\d mi por carretera$/);
  await expect(hero.locator('.bus-check-gps')).toHaveText(en ? /^GPS live · 1[2-9] seconds ago$/ : /^GPS en vivo · hace 1[2-9] segundos$/); // a slow computer lets a second or two pass
  // One fix is not a speed: never guess.
  await expect(check.locator('.bus-check-speed .bus-check-num').first()).toHaveText(en ? 'Measuring…' : 'Midiendo…');

  // The bus moves along the road; 30 seconds later there is a real speed.
  state.now += 30_000; state.observedAt += 30_000; Object.assign(state, at(0.8));
  await page.clock.fastForward(30_000);
  await expect(check.locator('.bus-check-speed .bus-check-num').first()).toHaveText(/^\d+ mph/);
  await expect(check.locator('.bus-check-speed .bus-check-num').nth(1)).toHaveText(en ? 'Measuring…' : 'Midiendo…'); // average needs 2 min
  await expect(page.getByRole('button', { name: en ? 'Lock onto this bus' : 'Seguir este autobús', exact: true })).toBeVisible();
  await expect(check.locator('.bus-check-map')).toContainText(en ? 'Your bus' : 'Tu autobús');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('.bus-check').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await check.screenshot({ path: `test-results/bus-check-live-${lang}.png` });

  // GPS goes quiet: the heart turns gray, live speed and miles disappear, the gap is named, and the
  // last spot and the speed measured before GPS stopped stay, marked as not current.
  state.now += 4 * 60_000;
  await page.clock.fastForward(4 * 60_000);
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(hero.locator('.bus-check-gps:not(.bus-check-last)')).toHaveText(en ? 'No GPS for 4 min' : 'Sin GPS por 4 min');
  await expect(hero.locator('.bus-check-last')).toContainText(en ? 'Last seen' : 'Visto por última vez');
  await expect(check.locator('.bus-check-speed')).toHaveCount(1);
  await expect(check.locator('.bus-check-speed')).toHaveAttribute('data-stale', /.*/);
  // Spot and speed come from the same fix here, so they share the "when last seen" wording.
  await expect(check.locator('.bus-check-speed .bus-check-lbl').first()).toHaveText(en ? 'Speed when last seen' : 'Velocidad al último reporte');
  await expect(hero.locator('.bus-check-miles')).toHaveCount(0);
  await expect(check.locator('.bus-check-map')).not.toContainText(en ? 'Your bus' : 'Tu autobús');
  expect((await new AxeBuilder({ page }).include('.bus-check').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await check.screenshot({ path: `test-results/bus-check-quiet-${lang}.png` });

  // Everything else is one tap away.
  const more = page.locator('.bus-check-more');
  await expect(more).toHaveText(en ? 'More details' : 'Más detalles');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#departure-more')).toBeVisible();

  // Neon Dec02 a: once locked, the lock panel owns the live map and past trips, so the bus check shows neither.
  await expect(check.locator('.bus-check-map')).toHaveCount(1);
  await page.getByRole('button', { name: en ? 'Lock onto this bus' : 'Seguir este autobús', exact: true }).click();
  await expect(check.locator('.bus-check-map')).toHaveCount(0);
  await expect(check.locator('.bus-check-hist')).toHaveCount(0);
});

for (const lang of ['en', 'es'] as const) test(`a bus NJ Transit reports as full says so with its age, until its report ends (${lang})`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, lang, { full: true }), line = page.locator('.bus-check-full');
  await expect(line).toHaveText(lang === 'en' ? /^Full NJ Transit, 1\d sec ago$/ : /^Lleno NJ Transit, hace 1\d s$/);
  expect((await new AxeBuilder({ page }).include('.bus-check').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await page.locator('.bus-check').screenshot({ path: `test-results/bus-full-${lang}.png` });
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('.bus-check-hero').screenshot({ path: `test-results/bus-full-large-${lang}.png` });
  // The same place with a new reading: the words go, the bus stays.
  state.full = false; await advanceGps(page, state, 0.5);
  await expect(line).toHaveCount(0);
  await expect(page.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'true');
  state.full = true; await advanceGps(page, state, 0.6);
  await expect(line).toHaveCount(1);
  // GPS stops: an old report says nothing about room.
  state.now += 4 * 60_000; await page.clock.fastForward(4 * 60_000);
  await expect(page.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'false');
  await expect(line).toHaveCount(0);
});

test('loads the map without a tap and keeps the live summary stable as ages change', async ({ page }) => {
  const mapChunks: string[] = [];
  page.on('request', request => {
    if (/\/assets\/(RouteMap|maplibre-gl-worker)-/.test(request.url())) mapChunks.push(request.url());
  });
  await setup(page, 'en');
  const hero = page.locator('.bus-check-hero');
  const summary = hero.getByRole('status');
  await expect(summary).toContainText(/NJ Transit predicts/);
  const before = await summary.textContent();
  const age = await hero.locator('.bus-check-gps').textContent();
  await page.clock.runFor(10_000);
  await expect(hero.locator('.bus-check-gps')).not.toHaveText(age!);
  await expect(summary).toHaveText(before!);
  await expect.poll(() => mapChunks.some(url => url.includes('/RouteMap-') && url.endsWith('.js'))).toBe(true);
});

test('a bus NJ Transit says already passed the stop never shows as alive, even with fresh GPS', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), check = page.locator('.bus-check'), hero = check.locator('.bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  await expect(hero.locator('.bus-check-miles')).toBeVisible();
  for (const fraction of [0.48, 0.56, 0.64, 0.72, 0.8]) await advanceGps(page, state, fraction);
  const estimate = hero.getByText(/^Dale!'s estimate:/);
  await expect(estimate).toBeVisible();
  state.departIn = -60_000;
  await advanceGps(page, state, 0.88);
  await expect(hero.locator('.bus-check-sub')).toHaveText('NJ Transit’s time for this bus at your stop has passed');
  await expect(estimate).toHaveCount(0);
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(check.locator('.bus-check-speed')).toHaveCount(0);
  await expect(hero.locator('.bus-check-gps')).toHaveCount(0);
  await expect(check.locator('.bus-check-map')).not.toContainText('Your bus');
});

test('Greptile #363: NJ Transit saying the bus skips the destination stop is shown, never "coming"', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), hero = page.locator('.bus-check .bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  state.destinationSkipped = true; state.now += 30_000; state.observedAt += 30_000;
  await page.clock.fastForward(30_000);
  await expect(hero.locator('.bus-check-sub')).toHaveText(/will skip your destination stop/);
  await expect(hero).toHaveAttribute('data-alive', 'false');
});

test('Greptile #363: the last GPS time is kept even when no fix lands on the route map', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en', { noGeometry: true, full: true }), hero = page.locator('.bus-check .bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  state.gps = false; state.now += 4 * 60_000;
  await page.clock.fastForward(4 * 60_000);
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(hero.locator('.bus-check-gps:not(.bus-check-last)')).toHaveText(/^No GPS for \d+ min$/);
});

test('Greptile #363: once locked, GPS from a different bus is not shown as the rider\'s bus', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), check = page.locator('.bus-check'), hero = check.locator('.bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  await page.getByRole('button', { name: 'Lock onto this bus', exact: true }).click();
  await expect(hero).toHaveAttribute('data-alive', 'true');
  state.lockVehicleId = 'bus-B';
  const departureReads = state.departureReads(), lockReads = state.lockReads();
  // Locking restarts the poll timer, so under a loaded test run one 30 s jump can land just before
  // the next poll. Keep stepping the clock (with fresh GPS each step) until a poll sees bus-B.
  await expect(async () => {
    state.now += 30_000; state.observedAt += 30_000;
    await page.clock.fastForward(30_000);
    await expect(hero).toHaveAttribute('data-alive', 'false', { timeout: 1_500 });
  }).toPass({ timeout: 15_000 });
  await expect(hero.locator('.bus-check-miles')).toHaveCount(0);
  expect(state.lockReads()).toBeGreaterThan(lockReads);
  expect(state.departureReads()).toBe(departureReads);
  // Only the locked bus's own earlier speed may show, marked as not current; bus-B's never does.
  await expect(check.locator('.bus-check-speed:not([data-stale])')).toHaveCount(0);
});

test('CodeRabbit #368: a last speed older than the last spot names its own time', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), check = page.locator('.bus-check'), hero = check.locator('.bus-check-hero');
  Object.assign(state, at(0.8));
  // Under a loaded run one 30 s jump can land just before a poll; keep stepping until a speed shows.
  await expect(async () => {
    state.now += 30_000; state.observedAt += 30_000;
    await page.clock.fastForward(30_000);
    await expect(check.locator('.bus-check-speed .bus-check-num').first()).toHaveText(/^\d+ mph/, { timeout: 1_500 });
  }).toPass({ timeout: 15_000 });
  const speedTime = await page.evaluate(t => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }), state.observedAt);
  // A newer fix about 1 km off the route has no road distance, so it moves the spot but adds no speed.
  state.now += 60_000; state.observedAt += 60_000; state.lat += 0.01;
  await page.clock.fastForward(60_000);
  await expect(hero.locator('.bus-check-gps')).toHaveText(/GPS live/);
  state.now += 4 * 60_000;
  await page.clock.fastForward(4 * 60_000);
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(check.locator('.bus-check-speed .bus-check-lbl').first()).toHaveText(new RegExp(`^(Speed|Stopped) at ${speedTime.replace(/\s/g, '\\s')}$`));
});

// Screenshot review of #368: at 150% text the Spanish map key split onto two lines with its dots out of line.
// Each mark stays beside its own words, stacked items keep their marks lined up (by their middles: the marks differ in size), and nothing spills sideways.
for (const width of [320, 390]) for (const scale of [150, 200]) test(`map key stays tidy with ${scale}% text at ${width} px (es, GPS quiet)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const state = await setup(page, 'es'), check = page.locator('.bus-check');
  await expect(check.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'true');
  state.now += 4 * 60_000;
  await page.clock.fastForward(4 * 60_000);
  await expect(check.locator('.bus-check-hero')).toHaveAttribute('data-alive', 'false');
  await page.evaluate(s => { document.documentElement.style.fontSize = `${s}%`; }, scale);
  const key = check.locator('.bus-check-mapkey');
  await expect(key).toContainText('Visto aquí por última vez');
  const items = await key.locator('.bus-check-keyitem').evaluateAll(els => els.map(el => {
    const dot = el.querySelector('.bus-check-key')!.getBoundingClientRect(), box = el.getBoundingClientRect();
    return { dotLeft: dot.left + dot.width / 2, dotMid: dot.top + dot.height / 2, top: box.top, bottom: box.bottom, left: box.left, right: box.right };
  }));
  // The rider's bus, another bus, the rider's stop, another stop: each as the map draws it.
  expect(items).toHaveLength(4);
  const keyBox = (await key.boundingBox())!;
  for (const it of items) {
    expect(it.dotMid, 'dot sits within its own item').toBeGreaterThan(it.top);
    expect(it.dotMid).toBeLessThan(it.bottom);
    expect(it.right, 'item stays inside the key').toBeLessThanOrEqual(keyBox.x + keyBox.width + 0.5);
  }
  if (items[1].top >= items[0].bottom - 1) expect(Math.abs(items[1].dotLeft - items[0].dotLeft), 'stacked marks line up').toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await key.screenshot({ path: `test-results/bus-check-mapkey-es-${width}-${scale}.png` });
});

// Codex #368: NJ Transit can send a GPS time with no usable position (worker/departures.ts drops conflicting
// equal-time fixes). That time is kept, so when GPS stops the card says how long, never "No GPS yet".
test('Codex #368: a GPS time without a position is kept once GPS stops', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), hero = page.locator('.bus-check .bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  state.gps = false; state.timeOnly = true; state.now += 2 * 60_000; state.observedAt = state.now - 5000;
  await page.clock.fastForward(2 * 60_000);
  await expect(hero).toHaveAttribute('data-alive', 'true');
  state.timeOnly = false; state.now += 4 * 60_000;
  await page.clock.fastForward(4 * 60_000);
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(hero.locator('.bus-check-gps:not(.bus-check-last)')).toHaveText(/^No GPS for 4 min$/);
});

// Codex #368 (4edd871): when a later report says the same GPS fix conflicts, the saved spot is dropped, so a
// quiet bus never shows a "Last seen near" place or map dot from a fix NJ Transit no longer stands behind.
test('Codex #368: a saved spot is dropped when NJ Transit reports conflict for it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), hero = page.locator('.bus-check .bus-check-hero');
  await expect(hero).toHaveAttribute('data-alive', 'true');
  // Each clock jump waits for the app's next departures poll, so a slow machine never checks between polls.
  const polled = () => page.waitForResponse(r => r.url().includes('/v1/departures?'));
  state.gps = false; state.conflict = true; state.now += 60_000;
  let poll = polled(); await page.clock.fastForward(60_000); await poll;
  await expect(hero).toHaveAttribute('data-alive', 'true');
  state.conflict = false; state.now += 4 * 60_000;
  poll = polled(); await page.clock.fastForward(4 * 60_000); await poll;
  await expect(hero).toHaveAttribute('data-alive', 'false');
  await expect(hero.locator('.bus-check-gps:not(.bus-check-last)')).toHaveText(/^No GPS for \d+ min$/);
  await expect(hero.locator('.bus-check-last')).toHaveCount(0);
});

// Jeff, Dec 4, 2026: the 10:10 PM 165 from the Port Authority showed "0 of 5" because a bus is never timed at the stop
// where its trip starts. Boarding there, past trips come from the stop where the rider gets off.
for (const lang of ['en', 'es'] as const) test(`past trips for a bus boarded where its trip starts use the stop to get off (${lang})`, async ({ page }) => {
  const asked: URLSearchParams[] = [];
  await setup(page, lang, { fromStopId: '1', now: Date.parse('2026-11-04T06:50:00-05:00'), onConfidence: url => asked.push(new URL(url).searchParams) });
  const isDestination = (q: URLSearchParams) => q.get('stop') === '3' && q.get('sched') === '07:40';
  await expect.poll(() => asked.some(isDestination)).toBe(true);
  // The Dashboard asks for boarding-stop ranges before Bus Check opens, and for each listed bus's usual arrival at Port Authority
  // (Jeff, Jan 1, 2027), which for the 7:00 bus is the same question as Bus Check's own.
  const usualArrival = (q: URLSearchParams) => q.get('stop') === '3' && q.get('sched') === '25:00';
  expect(asked.every(q => isDestination(q) || usualArrival(q) || (q.get('stop') === '1' && ['07:00', '24:10'].includes(q.get('sched') ?? '')))).toBe(true);
  const note = lang === 'en' ? `At ${c.name}, where you get off.` : `En ${c.name}, donde se baja.`;
  await expect(page.locator('.bus-check-hist').getByText(note)).toBeVisible();
});

// Jeff, Dec 5, 2026, on a trip with too little history of its own: "Yeah, the same hour... It's a good idea."
for (const lang of ['en', 'es'] as const) test(`a bus with too few trips of its own shows the buses of its hour, and says so (${lang})`, async ({ page }) => {
  const asked: (string | null)[] = [];
  await page.setViewportSize({ width: 390, height: 900 });
  await setup(page, lang, { fromStopId: '1', now: Date.parse('2026-11-04T06:50:00-05:00'), confidence: q => {
    asked.push(q.get('pool'));
    const [hour, minute] = q.get('sched')!.split(':').map(Number);
    const key: ConfidenceKey = { route: q.get('route')!, direction: Number(q.get('dir')) as 0 | 1, stopId: q.get('stop')!, schedMinute: hour! * 60 + minute!, dayType: q.get('day') as ConfidenceKey['dayType'] };
    if (q.get('pool') !== 'hour') return summarize(undefined, key, 'Synthetic fixture');
    const c = Array<number>(BUCKET_COUNT).fill(0); c[18] = 12; c[11] = 2;
    const { worst: _w, best: _b, earliest: _e, ...totals } = summarize({ c, d: '', f: '20260901', l: '20261103', w: [420, '20261103', NOW], b: [0, '20261102', NOW], e: [0, '20261102', NOW], u: [0, 0] }, key, 'Synthetic fixture') as Extract<ReturnType<typeof summarize>, { scope: 'trip' }>;
    return { ...totals, scope: 'hour', days: 6, hour };
  } });
  const card = page.locator('.bus-check-hist');
  await expect(card.getByRole('heading')).toHaveText(lang === 'en' ? 'Buses around this hour, 14 saved trips' : 'Autobuses de esta hora, 14 viajes guardados');
  await expect(card).toContainText(lang === 'en' ? 'Too few trips of this bus yet, so these are the weekday buses here between 7 and 8 AM.'
    : 'Aún hay pocos viajes de este autobús; estos son los autobuses de lunes a viernes aquí entre las 7 y las 8 a. m.');
  await expect(card).toContainText(lang === 'en' ? 'Usually 5 to 10 minutes late.' : 'Casi siempre de 5 a 10 minutos tarde.');
  // The Dashboard's usual range stays on the bus's own trips.
  expect(asked).toContain(null);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('.bus-check-hist').analyze()).violations).toEqual([]);
});

// Jeff, Dec 28, 2026: "It just stops, I guess, at the last GPS. And then when it gets a new reading, then it races to the
// next spot. That's not the idea. It should remain in constant motion."
test('the bus on the page keeps moving along its road, through new reports early and late', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await setup(page, 'en'), map = page.locator('.bus-check-map .route-map');
  await expect(map).toHaveAttribute('data-bus-at', /./, { timeout: 15000 });
  const share = async () => {
    const [lat, lon] = (await map.getAttribute('data-bus-at'))!.split(',').map(Number) as [number, number];
    const f = (lat - a.lat!) / (b.lat! - a.lat!), on = at(f);
    expect(distanceM({ lat, lon }, on), 'off the road').toBeLessThan(3);
    return f;
  };
  const report = async (fraction: number) => {
    state.now += 30_000; state.observedAt += 30_000; Object.assign(state, at(fraction));
    const poll = page.waitForResponse(r => r.url().includes('/v1/departures?')); await page.clock.fastForward(4_000); await poll;
  };
  for (const f of [0.43, 0.46, 0.49]) { await page.clock.fastForward(26_000); await report(f); }
  let last = await share(); const steps: number[] = [];
  // About 0.001 of the way a second; the reports then come in behind and ahead of that.
  for (const f of [0.505, 0.55, 0.575]) {
    for (let s = 0; s < 13; s++) { await page.clock.fastForward(2_000); const next = await share(); steps.push((next - last) / 0.002); last = next; }
    await report(f); last = await share();
  }
  expect(Math.min(...steps), 'stopped or backed up').toBeGreaterThan(0.2);
  expect(Math.max(...steps), 'raced').toBeLessThan(2);
});

test('the bus page and the Map tab both lead to the map of every bus', async ({ page }) => {
  await setup(page, 'en');
  await page.locator('.bus-check-map').getByRole('button', { name: strings.en.maps.every, exact: true }).click();
  await expect(page.locator('.live-map')).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('.bus-check-map')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.deps li[data-trip-instance="T1@20261104"]')).toBeVisible();
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.locator('.live-map')).toBeVisible();
});
