import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page } from '@playwright/test';
import { openMoreDetails } from '../helpers/moreDetails';
import { liveDataset, NOW } from '../helpers/liveBus';
import { LIVE_SOURCE, type LiveBusSnapshot } from '../../src/domain/liveBus';
import { stopNameCase } from '../../src/domain/stopNameCase';

const API = 'https://dale-live.test.workers.dev';
const oldFavorite = { id: 'old', label: 'My printed commute', fromStopId: 'N10', toStopId: 'N20', routeIds: ['165T'] };
/** `null`: NJ Transit has no report for this bus (Dale answers, no GPS). `'offline'`: Dale cannot be reached. */
async function setup(page: Page, response: () => LiveBusSnapshot | null | 'offline' | Promise<LiveBusSnapshot | null | 'offline'>, lang = 'en', wallTime = NOW, pinned = false) {
  await page.clock.install({ time: wallTime });
  await page.addInitScript(({ favorite, lang }) => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([favorite]));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'live-test', label: 'My live bus', fromStopId: '2', toStopId: '3', routeIds: ['10'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
  }, { favorite: oldFavorite, lang });
  await page.route(API + '/v1/departures?**', (route) => route.abort('failed'));
  await page.route(API + '/v1/geometry?**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', (route) => route.fulfill({ json: liveDataset, headers: { 'access-control-allow-origin': '*' } }));
  // This card loads on both the picker and the lock. Keep its synthetic response
  // local too: an unmocked request would try to resolve the fake API hostname.
  await page.route(API + '/v1/earlier-buses?**', route => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: {
      v: 1, query: { route: query.get('route'), stop: query.get('stop'), direction: Number(query.get('direction')) },
      generatedAt: NOW, coverageStart: NOW - 3600_000, through: NOW, gap: false, items: [],
    }, headers: { 'access-control-allow-origin': '*' } });
  });
  await page.route(API + '/v1/live?**', async (route) => {
    const body = await response();
    if (body === 'offline') return route.abort('failed');
    const json = body ?? packet(await page.evaluate(() => Date.now()), { observations: [], predictions: [] });
    await route.fulfill({ json, headers: { 'access-control-allow-origin': '*' } });
  });
  await page.goto(pinned ? '/?live=1&now=2026-11-04T07:20' : '/?live=1');
  await page.getByRole('button', { name: /7:20/ }).first().click();
  await page.getByRole('button', { name: lang === 'en' ? 'Lock onto this bus' : 'Seguir este autobús', exact: true }).click();
}
function packet(now = NOW, patch: Partial<LiveBusSnapshot> = {}): LiveBusSnapshot {
  return { v: 1, source: LIVE_SOURCE, feedVersion: liveDataset.meta.feedVersion, tripInstanceId: 'T1@20261104', receivedAt: now,
    vehicles: { state: 'ok', timestamp: now - 10_000 }, updates: { state: 'ok', timestamp: now - 10_000 },
    observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: now - 15_000, lat: 40.89, lon: -74.04 }],
    updatedAt: now - 20_000, predictions: [{ stopIndex: 1, at: NOW + 300_000, observedAt: now - 20_000, kind: 'departure' }], skippedStops: [], ...patch };
}
/** The next check is set only once the first answer is in, so a clock jump before that skips the check it is meant to reach. */
const firstAnswer = (page: Page) => expect(page.getByTestId('live-bus-status')).toContainText('LIVE REPORT');
const saved = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('arriba.lock.v1.g2') ?? 'null'));

test('a fresh report between clock ticks binds immediately; a future receipt still fails closed', async ({ page }) => {
  let invalidFuture = false, receivedAt = 0;
  await setup(page, async () => {
    // Actual browser time advances while the response is in flight, less than a display tick.
    await page.clock.runFor(500);
    // Keep the invalid case well outside the30s tolerance even if another display tick fires.
    receivedAt = await page.evaluate(() => Date.now()) + (invalidFuture ? 60_000 : 0);
    const sample = packet(receivedAt);
    return { ...sample, vehicles: { state: 'ok', timestamp: receivedAt }, updates: { state: 'ok', timestamp: receivedAt },
      observations: [{ ...sample.observations[0]!, observedAt: receivedAt, vehicleId: invalidFuture ? 'bus-B' : 'bus-A' }],
      updatedAt: receivedAt, predictions: sample.predictions.map(p => ({ ...p, observedAt: receivedAt })) };
  });
  await expect(page.getByTestId('live-bus-status')).toContainText('NJ TRANSIT GPS · LIVE REPORT');
  const first = await saved(page);
  expect(first.session.lock.vehicleId).toBe('bus-A');
  expect(first.session.history).toHaveLength(1);
  expect(first.session.history[0].observedAt).toBe(receivedAt);
  invalidFuture = true;
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('No live GPS for this bus right now.');
  const after = await saved(page);
  expect(after.session.lock.vehicleId).toBe('bus-A');
  expect(after.session.history).toHaveLength(1);
  expect(after.session.lock.pending).toBeUndefined();
});

test('live GPS/prediction → missing feed → explicitly estimated schedule → recovered same bus', async ({ page }) => {
  let body: LiveBusSnapshot | null = packet();
  await setup(page, () => body);
  await expect(page.getByTestId('live-bus-status')).toContainText('NJ TRANSIT GPS · LIVE REPORT');
  await expect(page.getByTestId('live-bus-status')).toContainText('NJ Transit predicts departure at 7:25 AM');
  expect((await saved(page)).session.lock.vehicleId).toBe('bus-A');
  body = null;
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('No live GPS for this bus right now.');
  await expect(page.getByTestId('schedule-projection').locator('progress')).toBeVisible();
  expect((await saved(page)).session.history).toHaveLength(1);
  expect((await saved(page)).session.lock.status).toBe('stale');
  body = packet(NOW + 61_000);
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('NJ TRANSIT GPS · LIVE REPORT');
  await expect(page.getByTestId('signal-warning')).toHaveCount(0);
  const lock = await saved(page);
  expect(lock.session.lock.vehicleId).toBe('bus-A'); expect(lock.session.history).toHaveLength(2);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('arriba.favorites.v1')!))).toEqual([oldFavorite]);
});

test('ambiguous and stale snapshots never bind a bus or claim a current prediction', async ({ page }) => {
  const first = packet(), point = first.observations[0]!;
  let body = packet(NOW, { observations: [point, { ...point, vehicleId: 'bus-B' }] });
  await setup(page, () => body);
  await expect(page.getByTestId('live-bus-status')).toContainText('BUS MATCH UNCERTAIN');
  expect((await saved(page)).session.history).toHaveLength(0);
  body = packet(NOW, { vehicles: { state: 'stale', timestamp: NOW - 600_000 }, updates: { state: 'stale', timestamp: NOW - 600_000 } });
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('No live GPS for this bus right now.');
  await expect(page.getByTestId('live-bus-status')).not.toContainText('NJ Transit predicts');
  expect((await saved(page)).session.lock.status).toBe('scheduled_only');
  expect((await saved(page)).session.lock.vehicleId).toBeUndefined();
});

test('a replacement requires confirmation; only a fresh official cancellation cancels the selected trip', async ({ page }) => {
  let body = packet();
  await setup(page, () => body);
  await expect(page.getByTestId('live-bus-status')).toContainText('LIVE REPORT');
  body = packet(NOW + 31_000, { observations: [{ ...packet(NOW + 31_000).observations[0]!, vehicleId: 'bus-B' }] });
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('DIFFERENT BUS REPORTED');
  expect((await saved(page)).session.lock.vehicleId).toBe('bus-A'); expect((await saved(page)).session.lock.status).toBe('needs_confirmation');
  body = packet(NOW + 62_000, { cancelledAt: NOW + 60_000 });
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('NJ TRANSIT REPORTS THIS TRIP CANCELLED');
  expect((await saved(page)).session.lock.status).toBe('cancelled');
});

test('Spanish live fallback is clear and fits a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  let body: LiveBusSnapshot | null = packet();
  await setup(page, () => body, 'es');
  await expect(page.getByTestId('live-bus-status')).toContainText('REPORTE EN VIVO');
  body = null;
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId('live-bus-status')).toContainText('No hay GPS en vivo de este autobús ahora.');
  await expect(page.getByTestId('live-bus-status').locator(':scope > p')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});


test('live schedule is available offline without turning a saved position into live GPS', async ({ page }) => {
  await setup(page, () => packet());
  await expect(page.getByTestId('live-bus-status')).toContainText('LIVE REPORT');
  await page.route(API + '/v1/geometry?**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', (route) => route.abort('failed'));
  await page.route(API + '/v1/live?**', (route) => route.abort('failed'));
  // Reload only after the lock is actually saved; under load the save can trail the live render.
  await expect.poll(async () => (await saved(page))?.session?.lock?.vehicleId).toBe('bus-A');
  await page.reload();
  await expect(page.getByText(/Showing the schedule saved/)).toBeVisible();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  // Offline: Dale cannot be reached, which is not blamed on NJ Transit.
  await expect(page.getByTestId('live-bus-status')).toContainText("Can't reach Dale! right now.");
  expect((await saved(page)).session.lock.vehicleId).toBe('bus-A');
});

test('polling stops while hidden and resumes when visible; feed warnings pass accessibility checks', async ({ page }) => {
  let calls = 0;
  await setup(page, () => { calls++; return packet(); });
  await expect(page.getByTestId('live-bus-status')).toContainText('LIVE REPORT');
  const before = calls;
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.fastForward(90_000); expect(calls).toBe(before);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => calls).toBeGreaterThan(before);
  const violations = (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations;
  expect(violations).toEqual([]);
});

test('known skipped stops pause automatic get-off guidance without cancelling the trip', async ({ page }) => {
  await setup(page, () => packet(NOW, { skippedStops: [2] }));
  await expect(page.getByTestId('live-bus-status')).toContainText('LIVE REPORT');
  await expect.poll(async () => (await saved(page)).session.stopChanges?.indices).toEqual([2]);
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click();
  await page.getByRole('button', { name: 'I boarded', exact: true }).click();
  await expect(page.getByRole('dialog').getByText(/automatic get-off instructions are paused/)).toBeVisible();
  expect((await saved(page)).session.lock.status).not.toBe('cancelled');
});

for (const offset of [-86_400_000, 86_400_000]) test(`live reports use the app clock when pinned time differs from wall time by ${offset} ms`, async ({ page }) => {
  await setup(page, () => packet(), 'en', NOW + offset, true);
  await expect(page.getByTestId('live-bus-status')).toContainText('LIVE REPORT');
  expect((await saved(page)).session.lock.status).toBe('tracked');
  expect((await saved(page)).session.history).toHaveLength(1);
});


test('destination arrival requires an exact official stopped-at report and retains the first time through ride end', async ({ page }) => {
  let body = packet(); await setup(page, () => body); await firstAnswer(page);
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click();
  await expect(page.locator('.destination-arrival')).toContainText('Arrival not confirmed');
  await page.getByRole('button', { name: 'I boarded', exact: true }).click();
  const dialog = page.getByRole('dialog'), result = dialog.locator('.destination-arrival');
  const stop = liveDataset.stops.find(s => s.id === '3')!;
  const next = NOW + 31000;
  body = packet(next, { observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: next - 15000, lat: stop.lat!, lon: stop.lon!, stopCall: { stopId: '3', stopIndex: 2, status: 'stopped_at' } }] });
  await page.clock.fastForward(31000);
  await expect(result).toContainText('NJ Transit observed the bus stopped');
  await expect(result).toContainText('The bus may have arrived before this GPS report');
  const arrival = await page.evaluate(() => JSON.parse(localStorage.getItem('arriba.arrival.v1.g2')!));
  expect(arrival.at).toBe(next - 15000); expect(arrival.source).toBe('njt_stopped_at'); expect(arrival.scheduledAt).toBeDefined();
  expect(arrival).not.toHaveProperty('lat');
  body = packet(next + 31000); await page.clock.fastForward(31000);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('arriba.arrival.v1.g2')!).at)).toBe(arrival.at);
  await dialog.getByRole('button', { name: 'I got off', exact: true }).click();
  await expect(page.locator('.bus-lock .destination-arrival')).toContainText('NJ Transit observed the bus stopped');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.locator('.last-arrival summary').click(); await expect(page.locator('.last-arrival')).toContainText('NJ Transit observed the bus stopped');
  await page.reload(); await page.locator('.last-arrival summary').click(); await expect(page.locator('.last-arrival')).toContainText('NJ Transit observed the bus stopped');
});

// NJ Transit's bus feed never sends a stopped-at report, so GPS fixes alone have to carry both facts (review, Dec 23, 2026).
const gpsOnly = (now: number, lat: number, lon: number) => packet(now, { observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: now - 15000, lat, lon }] });

test('GPS alone tells a waiting rider the locked bus is past their stop, as Dale’s estimate', async ({ page }) => {
  const stop = liveDataset.stops.find(s => s.id === '3')!;
  let body = gpsOnly(NOW, stop.lat! + 0.0025, stop.lon! - 0.0015); await setup(page, () => body); await firstAnswer(page);
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  // One fix near the far end proves nothing yet.
  expect((await saved(page)).session.phase).toBe('waiting');
  const next = NOW + 31000; body = gpsOnly(next, stop.lat!, stop.lon!);
  await page.clock.fastForward(31000);
  const notice = page.locator('.bus-lock p.warn').filter({ hasText: 'The bus already passed' });
  await expect(notice).toContainText('Dale!’s estimate from NJ Transit GPS');
  await expect(page.locator('#backup-buses-heading + p')).toContainText('NJ Transit’s GPS shows your bus past your stop (Dale!’s estimate)');
  await expect(page.locator('.bus-lock')).not.toContainText(/without stopping|already stopped past/);
  // The countdown card at the top must not keep saying the bus is coming.
  await expect(page.getByText('NJ Transit’s GPS shows this bus past your stop (Dale!’s estimate)').first()).toBeVisible();
  await expect(page.locator('main')).not.toContainText(/min away|Coming ·/);
  const session = (await saved(page)).session;
  expect(session.phase).toBe('passed'); expect(session.stopCalls ?? []).toEqual([]); expect(session.reports).toEqual([]);
  expect(session.gpsPass).toMatchObject({ reached: 2, at: next - 15000, observedAt: next - 15000, vehicleId: 'bus-A' });
  // Only a position along the trip is kept, never coordinates.
  expect(Object.keys(session.gpsPass).sort()).toEqual(['at', 'carry', 'observedAt', 'reached', 'vehicleId']);
});

test('GPS alone records a boarded rider’s arrival as an estimate', async ({ page }) => {
  const stop = liveDataset.stops.find(s => s.id === '3')!;
  let body = gpsOnly(NOW, stop.lat! + 0.0025, stop.lon! - 0.0015); await setup(page, () => body); await firstAnswer(page);
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click(); await page.getByRole('button', { name: 'I boarded', exact: true }).click();
  const result = page.getByRole('dialog').locator('.destination-arrival');
  await expect(result).toContainText('Arrival not confirmed');
  const next = NOW + 31000; body = gpsOnly(next, stop.lat!, stop.lon!);
  await page.clock.fastForward(31000);
  await expect(result).toContainText('Estimated arrival');
  await expect(result).toContainText('Dale!’s estimate from NJ Transit GPS');
  await expect(result).not.toContainText('NJ Transit observed the bus stopped');
  const arrival = await page.evaluate(() => JSON.parse(localStorage.getItem('arriba.arrival.v1.g2')!));
  expect(arrival.source).toBe('gps_estimate'); expect(arrival.at).toBe(next - 15000); expect(arrival).not.toHaveProperty('lat');
  expect((await saved(page)).session.phase).toBe('onboard');
});

test('manual destination confirmation has its own source and is distinct from ending a ride', async ({ page }) => {
  await setup(page, () => null);
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click(); await page.getByRole('button', { name: 'I boarded', exact: true }).click();
  const dialog = page.getByRole('dialog'); await expect(dialog.locator('.destination-arrival')).toContainText('Arrival not confirmed');
  await dialog.getByRole('button', { name: 'I’ve reached Port Authority Bus Terminal', exact: true }).click();
  await expect(dialog.locator('.destination-arrival')).toContainText('Arrival you reported');
  await expect(dialog.locator('.destination-arrival')).toContainText('not an NJ Transit observation');
  await dialog.getByRole('button', { name: 'I got off', exact: true }).click();
  await expect(page.locator('.bus-lock .destination-arrival')).toContainText('Arrival you reported');
});

for (const cancelled of [false, true]) test(`same-packet ${cancelled ? 'cancellation' : 'destination skip'} blocks stopped-at arrival confirmation`, async ({ page }) => {
  let body = packet(); await setup(page, () => body);
  // Board first: arrival confirmation is for a rider on the bus. A rider only watching would see
  // "The bus already passed" instead, where the arrival box is hidden (chase step 2).
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click(); await page.getByRole('button', { name: 'I boarded', exact: true }).click();
  const stop = liveDataset.stops.find(s => s.id === '3')!, at = NOW + 31000;
  body = packet(at, { observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: at - 15000, lat: stop.lat!, lon: stop.lon!, stopCall: { stopId: '3', stopIndex: 2, status: 'stopped_at' } }],
    ...(cancelled ? { cancelledAt: at - 20000 } : { skippedStops: [2] }) });
  await page.clock.fastForward(31000);
  await expect(page.getByRole('dialog').locator('.destination-arrival')).toContainText('Arrival not confirmed');
  expect(await page.evaluate(() => localStorage.getItem('arriba.arrival.v1.g2'))).toBeNull();
});


test('tracker opens close to bus, keeps manual overview, and offers transit geography plus a line diagram', async ({ page }) => {
  const errors: string[] = [], outside: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(`${m.text()} (${m.location().url})`); });
  page.on('request', r => { const host = new URL(r.url()).hostname; if (!['localhost', 'dale-live.test.workers.dev'].includes(host)) outside.push(host); });
  const stop = liveDataset.stops.find(s => s.id === '2')!;
  const body = packet(); body.observations[0] = { ...body.observations[0]!, lat: stop.lat!, lon: stop.lon! };
  // The Dashboard's usual-range lookup is not part of this test; it fails quietly as if offline.
  await page.route('**/v1/arrival-confidence?**', r => r.abort('failed'));
  // The other-buses list is not part of this test either.
  await page.route('**/v1/buses', r => r.abort('failed'));
  // Nor are the notices for the saved trip, nor the small copy of the timetable: the full one answers here.
  await page.route('**/v1/latest', r => r.abort('failed'));
  await page.route('**/v2/schedule', r => r.abort('failed'));
  await setup(page, () => body);
  await expect(page.locator('.waiting-map .map-views .route-map .maplibregl-canvas')).toBeVisible({ timeout: 15000 });
  // Only timetable rows have left so far: the Just left button shows them, never as live.
  await openMoreDetails(page);
  await expect(page.locator('.just-left')).toContainText('Just left');
  await expect(page.locator('.just-left')).not.toContainText('left your stop');
  const wrapper = page.locator('.waiting-map .map-views'), map = wrapper.locator('.route-map');
  await expect(map.locator('.maplibregl-canvas')).toBeVisible({ timeout: 15000 }).catch(error => { throw new Error(String(error) + '\nMap diagnostics: ' + errors.join(' | ')); }); await expect(map).toHaveAttribute('data-camera', 'bus');
  // The street map is tilted with standing buildings (D110) and has a compass; the whole-route view lies flat.
  await expect(map).toHaveAttribute('data-tilt', '3d'); await expect(map).toHaveAttribute('data-pitch', '62');
  await expect(map.getByRole('button', { name: /reset north/i })).toBeVisible();
  await wrapper.getByRole('button', { name: 'Whole route', exact: true }).click(); await expect(map).toHaveAttribute('data-camera', 'route');
  await expect(map).toHaveAttribute('data-pitch', '0');
  await page.clock.fastForward(31000); await expect(map).toHaveAttribute('data-camera', 'route'); await expect(map).toHaveAttribute('data-pitch', '0');
  await wrapper.getByRole('button', { name: 'Zoom to bus', exact: true }).click(); await expect(map).toHaveAttribute('data-camera', 'bus');
  await expect(map).toHaveAttribute('data-pitch', '62');
  await wrapper.getByRole('button', { name: 'Transit map', exact: true }).click();
  await expect(map).toHaveAttribute('data-presentation', 'transit'); await expect(map.locator('.maplibregl-canvas')).toBeVisible({ timeout: 15000 });
  // The plain transit map stays flat, with no compass.
  await expect(map).toHaveAttribute('data-tilt', 'flat'); await expect(map).toHaveAttribute('data-pitch', '0');
  await expect(map.getByRole('button', { name: /reset north/i })).toHaveCount(0);
  await expect(map).toContainText('OpenStreetMap');
  await page.waitForLoadState('networkidle'); await wrapper.screenshot({ path: 'test-results/transit-map-preview.png' });
  await wrapper.getByRole('button', { name: 'Line diagram', exact: true }).click();
  await expect(wrapper.locator('.transit-line-map')).toContainText('spacing is not distance');
  await expect(wrapper.locator('.line-stations [data-state="alight"]')).toContainText('Your destination');
  await wrapper.screenshot({ path: 'test-results/line-diagram-preview.png' });
  expect(outside).toEqual([]);
  expect(errors.filter(e => !/favicon|net::ERR_FAILED/.test(e))).toEqual([]);
});

test('onboard fresh GPS stays observed, highlights current not upcoming stop, and tolerates stale predictions',async({page})=>{
 const boarding=liveDataset.stops.find(s=>s.id==='2')!, destination=liveDataset.stops.find(s=>s.id==='3')!;
 let body:LiveBusSnapshot|null=packet(NOW,{updatedAt:NOW-600000,predictions:[]});
 body.observations[0]={...body.observations[0]!,lat:boarding.lat!,lon:boarding.lon!};
 // This case begins with accepted fresh GPS, independent of response/render timing.
 let release!: (value: LiveBusSnapshot) => void;
 const initial = new Promise<LiveBusSnapshot>(resolve => { release = resolve; });
 let firstResponse = true;
 await setup(page,()=> { if (!firstResponse) return body; firstResponse = false; return initial; });
 await expect(page.getByTestId('live-bus-status')).toContainText('Checking NJ Transit');
 release(body);
 await expect(page.locator('.lock-status')).toHaveAttribute('data-status', 'tracked');

 await page.getByRole('button',{name:'I’m waiting at this stop',exact:true}).click();
 await expect(page.locator('.lock-phase')).toHaveText('Waiting at this stop');
 await page.getByRole('button',{name:'Bus arrived',exact:true}).click();
 await page.getByRole('button',{name:'I boarded',exact:true}).click();
 const ride=page.getByRole('dialog');const strip=ride.locator('.strip');
 await expect(strip.locator('[data-current="true"]')).toHaveCount(1);
 await expect(strip.locator('[data-current="true"]')).toContainText(stopNameCase(boarding.name));
 await expect(strip.locator('[data-state="next"][data-current="true"]')).toHaveCount(0);
 await strip.screenshot({path:'test-results/observed-gps-at-stop.png'});
 await page.clock.fastForward(20000);
 await expect(ride.locator('.progress-source')).not.toContainText('Estimated');
 await expect(ride.getByTestId('signal-warning')).toHaveCount(0);
 const time=NOW+31000;
 body=packet(time,{updatedAt:NOW-600000,predictions:[],observations:[{...body.observations[0]!,observedAt:time,lat:(boarding.lat!+destination.lat!)/2,lon:(boarding.lon!+destination.lon!)/2}]});
 await page.clock.fastForward(31000);
 await expect(strip.locator('[data-current="true"]')).toHaveCount(0);
 await expect(ride.locator('.progress-source')).toContainText("From the bus's GPS");
 await expect(ride.getByTestId('signal-warning')).toHaveCount(0);
 await strip.screenshot({path:'test-results/observed-gps-current-stop.png'});
 // Street map, Transit map and Line diagram share one row (owner, #155).
 const tops = await ride.locator('.map-views [role="group"] .chip').evaluateAll(nodes => nodes.map(n => Math.round(n.getBoundingClientRect().top)));
 expect(tops).toHaveLength(3); expect(new Set(tops).size).toBe(1);
 await ride.getByRole('button',{name:'Line diagram',exact:true}).click();
 await expect(ride.locator('.line-bus-between')).toHaveCount(1);
 await expect(ride.locator('.line-stations [data-current="true"]')).toHaveCount(0);
 body=null;
 await page.clock.fastForward(121000);
 await expect(strip.locator('[data-current="true"]')).toHaveCount(0);
 await expect(ride.getByTestId('signal-warning')).toContainText('No live GPS for this bus right now.');
});



for(const stale of [false,true]) test(`missing GPS retains independently fresh departure prediction (stale=${stale})`,async({page})=>{
 const body=packet(NOW,{observations:stale?packet().observations.map(o=>({...o,observedAt:NOW-600000})):[]});
 await setup(page,()=>body);
 const notice=page.getByTestId('live-bus-status');
 await expect(notice).toContainText('No live GPS for this bus right now.');
 await expect(notice).toContainText('NJ Transit predicts departure at 7:25 AM');
 await expect(notice).not.toContainText('Refreshes about every');
 await expect(notice.locator(':scope > p')).toHaveCount(1);
});

test('missing GPS never renders a departure prediction on a cancelled snapshot',async({page})=>{
 const body=packet(NOW,{observations:[],cancelledAt:NOW-1000});
 await setup(page,()=>body);
 await expect(page.getByTestId('live-bus-status')).not.toContainText('NJ Transit predicts departure');
});

// Waiting controls must also work before the first GPS reply, without losing rider state.
test('waiting can begin before GPS arrives and survives the first feed response', async ({ page }) => {
  let release!: (value: LiveBusSnapshot) => void;
  const pending = new Promise<LiveBusSnapshot>(resolve => { release = resolve; });
  await setup(page, () => pending);
  await expect(page.getByTestId('live-bus-status')).toContainText('Checking NJ Transit');
  await page.getByRole('button', { name: 'I’m waiting at this stop', exact: true }).click();
  await expect(page.locator('.lock-phase')).toHaveText('Waiting at this stop');
  release(packet(NOW, { updatedAt: NOW - 600000, predictions: [] }));
  await expect(page.locator('.lock-status')).toHaveAttribute('data-status', 'tracked');
  await expect(page.locator('.lock-phase')).toHaveText('Waiting at this stop');
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click();
  await expect(page.locator('.lock-phase')).toHaveText('You reported: bus arrived');
});

// The bus drives on past its newest report at the speed it was going (Jeff, Dec 28, 2026: "It should remain in constant motion").
// A phone set to less motion gets the same: only the Settings switch stills the bus (D139).
for (const still of [false, true]) {
  test(`bus dot ${still ? 'jumps with live motion switched off in Settings' : 'glides on from one GPS report through the next, also on a phone set to less motion'}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: still ? 'no-preference' : 'reduce' });
    if (still) await page.addInitScript(() => new MutationObserver(() => {
      if (document.documentElement && document.documentElement.dataset.liveMotion !== 'off') document.documentElement.dataset.liveMotion = 'off';
    }).observe(document, { attributes: true, childList: true, subtree: true, attributeFilter: ['data-live-motion'] }));
    const stop = liveDataset.stops.find(s => s.id === '2')!;
    const first = { lat: stop.lat!, lon: stop.lon! }, second = { lat: stop.lat! + 0.002, lon: stop.lon! + 0.001 }, third = { lat: stop.lat! + 0.004, lon: stop.lon! + 0.002 };
    let at = first, age = 15_000;
    await page.route('**/v1/arrival-confidence?**', r => r.abort('failed'));
    await setup(page, async () => {
      const now = await page.evaluate(() => Date.now()), body = packet(now);
      body.observations[0] = { ...body.observations[0]!, observedAt: now - age, ...at };
      return body;
    });
    const map = page.locator('.waiting-map .map-views .route-map');
    await expect(map.locator('.maplibregl-canvas')).toBeVisible({ timeout: 15000 });
    const key = (p: { lat: number; lon: number }) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
    await expect(map).toHaveAttribute('data-bus-at', key(first), { timeout: 15000 });
    await map.evaluate(node => {
      const seen: string[] = []; (window as unknown as { busSeen: string[] }).busSeen = seen;
      new MutationObserver(() => { const v = (node as HTMLElement).dataset.busAt; if (v && seen.at(-1) !== v) seen.push(v); })
        .observe(node, { attributes: true, attributeFilter: ['data-bus-at'] });
    });
    at = second; age = 5_000;
    await page.clock.fastForward(31_000);
    if (still) await expect(map).toHaveAttribute('data-bus-at', key(second), { timeout: 15000 });
    else {
      await expect.poll(async () => Number((await map.getAttribute('data-bus-at'))!.split(',')[0]), { timeout: 15000 }).toBeGreaterThan(first.lat);
      // A third report, as far on again: by then the bus has driven past the second.
      at = third; await page.clock.fastForward(31_000); await page.clock.fastForward(20_000);
    }
    const seen = await page.evaluate(() => (window as unknown as { busSeen: string[] }).busSeen);
    const lats = seen.map(v => Number(v.split(',')[0])), lons = seen.map(v => Number(v.split(',')[1]));
    // It only moves forward, on the line through the two reports, never as far again as they are apart.
    for (const lat of lats) { expect(lat).toBeGreaterThanOrEqual(first.lat - 1e-6); expect(lat).toBeLessThanOrEqual(third.lat + 0.004); }
    seen.forEach((_, i) => expect(lons[i]! - first.lon).toBeCloseTo((lats[i]! - first.lat) / 2, 5));
    if (!still) expect(lats.at(-1)).toBeGreaterThan(second.lat);
    expect([...lats].sort((a, b) => a - b)).toEqual(lats);
    if (still) expect(seen).toEqual([key(second)]);
    // A jump draws the new report alone; a glide draws at least one place before it. A slow machine draws few
    // frames (GitHub's runner drew exactly 3 twice on Dec 23), so the count asked for is only "more than a jump".
    else expect(seen.length).toBeGreaterThan(1);
  });
}

for (const lang of ['en', 'es']) test(`a place from NJ Transit's second bus feed counts as live GPS and says where it came from (${lang})`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page, async () => {
    const now = await page.evaluate(() => Date.now()), sample = packet(now);
    return { ...sample, observations: [{ ...sample.observations[0]!, via: 'busdv2' }] };
  }, lang);
  const card = page.getByTestId('live-bus-status');
  await expect(card).toContainText(lang === 'en' ? 'NJ TRANSIT GPS · LIVE REPORT' : 'GPS DE NJ TRANSIT · REPORTE EN VIVO');
  await expect(card).toContainText(lang === 'en' ? 'its main one does not have this bus' : 'la principal no muestra este autobús');
  await expect.poll(async () => (await saved(page))?.session?.lock.vehicleId).toBe('bus-A');
  if (process.env.SHOT_DIR) { await card.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SHOT_DIR}/second-${lang}.png` }); }
});
