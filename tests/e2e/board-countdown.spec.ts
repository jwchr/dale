import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { DepartureRequest } from '../../src/domain/liveDepartures';
import type { Dataset } from '../../src/domain/types';
import { strings } from '../../src/ui/i18n';
import { dataset } from '../helpers/gates';

// D96: the terminal board's countdown and gate on a bus with no GPS. D97: no direction buttons in New York.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
const API = 'https://dale-live.test.workers.dev', headers = { 'access-control-allow-origin': '*' };
const NOW = Date.UTC(2026, 11, 12, 22, 20); // Saturday, 5:20 PM Eastern
const time = (h: number, m: number) => [h * 3600 + m * 60, h * 3600 + m * 60 + 300, h * 3600 + m * 60 + 2400];
const ds: Dataset = { ...dataset,
  stops: dataset.stops.map(s => ({ ...s, ...(s.terminal ? { lat: 40.757, lon: -73.991 } : { lat: 40.88, lon: -74.04 }) })),
  patterns: [{ ...dataset.patterns[0]!, headsign: '165 WESTWOOD' }, { id: 'in', routeId: 'r', directionId: 1, headsign: '165 NEW YORK', stopIds: ['d', 'p'] }],
  trips: [{ ...dataset.trips[0]!, id: 'soon', times: time(17, 35) }, { ...dataset.trips[0]!, id: 'late', times: time(17, 50) }, { ...dataset.trips[0]!, id: 'far', times: time(18, 30) }, { ...dataset.trips[0]!, id: 'night', times: time(22, 30) },
    { ...dataset.trips[0]!, id: 'back', patternId: 'in', times: [17 * 3600 + 2400, 18 * 3600 + 1200] }],
};
const row = (at: string, status: string, gate = '212_1', header = '165 WESTWOOD') => ({ route: '165', header, sched: `12/12/2026 ${at}:00 PM`, status, gate });
interface State { rows: ReturnType<typeof row>[]; age: number; gps?: boolean; cancelled?: boolean; now?: number }

async function open(page: Page, state: State, lang: 'en' | 'es' = 'en') {
  const now = state.now ?? NOW;
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
  await page.addInitScript(lang => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'home', label: 'Home', fromStopId: 'd', toStopId: 'p', routeIds: [], returnStops: { fromStopId: 'p', toStopId: 'd' } }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light', tourSeen: true, count: 3 }));
  }, lang);
  await page.route(API + '/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/v1/schedule') return route.fulfill({ headers, json: ds });
    if (url.pathname === '/v1/pabt-gates') return route.fulfill({ headers, json: { v: 1, stop: 'PABT', source: 'NJ Transit', ageSeconds: state.age, truncated: false, rows: state.rows } });
    if (url.pathname === '/v1/departures') {
      const queries = JSON.parse(url.searchParams.get('q')!) as DepartureRequest[], at = now - 10_000;
      return route.fulfill({ headers, json: { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: now, vehicles: { state: 'ok', timestamp: at }, updates: { state: 'ok', timestamp: at },
        items: queries.map(query => ({ query, updatedAt: at, ...(state.cancelled ? { cancelledAt: at } : {}),
          ...(state.gps && query.tripId === 'soon' ? { gps: { tripInstanceId: `soon@20261212`, vehicleId: 'bus-A', observedAt: at, lat: 40.757, lon: -73.991 }, gpsObservedAt: at, departure: { stopIndex: query.stopIndex, kind: 'departure', at: now + 15 * 60_000, observedAt: at } } : {}) })) } });
    }
    return route.abort('failed');
  });
}
const toNj = (page: Page, lang: 'en' | 'es' = 'en') => page.getByRole('button', { name: strings[lang].dash.toNewJersey }).click();
const openTrip = async (page: Page, id: string) => { await page.locator(`.dep-boards > li[data-trip-instance="${id}@20261212"]`).getByRole('button').first().click(); await expect(page.locator('.bus-check-hero')).toBeVisible(); };

test('a bus with no GPS shows the terminal board: minutes, gate, source and age', async ({ page }) => {
  await open(page, { age: 60, rows: [row('05:35', 'in 16 mins'), row('05:50', 'in 42 mins', '213_2'), row('06:30', '06:30 PM', '214')] });
  await page.goto('/'); await toNj(page); await openTrip(page, 'soon');
  const hero = page.locator('.bus-check-hero');
  await expect(hero.locator('.bus-check-big')).toHaveText(/^Leaves in\s15\smin$/);
  await expect(hero.locator('.bus-check-gate')).toHaveText('Gate 212, door 1');
  await expect(hero).toContainText('Scheduled 5:35 PM');
  await expect(hero).toContainText('NJ Transit board · 1 min ago');
  await expect(hero).not.toContainText('late');
  await expect(hero.locator('.gate-disagree')).toHaveCount(0);
  await page.clock.resume(); // axe waits on timers
  const { violations } = await new AxeBuilder({ page }).include('.bus-check').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map(v => v.id)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test('a late bus says so; a clock that repeats the timetable adds only the gate', async ({ page }) => {
  await open(page, { age: 0, rows: [row('05:35', 'All Aboard'), row('05:50', 'in 42 mins', '213_2'), row('06:30', '06:30 PM', '214')] });
  await page.goto('/'); await toNj(page); await openTrip(page, 'late');
  const hero = page.locator('.bus-check-hero');
  await expect(hero.locator('.bus-check-big')).toHaveText(/^Leaves in\s42\smin$/);
  await expect(hero).toContainText(/Leaving about 12\smin late/);
  await page.goBack(); await openTrip(page, 'far');
  await expect(hero.locator('.bus-check-gate')).toHaveText('Gate 214');
  await expect(hero.locator('.bus-check-big')).toHaveText('Scheduled 6:30 PM');
  await page.goBack(); await openTrip(page, 'soon');
  await expect(hero.locator('.bus-check-big')).toHaveText('Boarding now');
});

test('a posted gate the printed schedule disagrees with keeps its warning', async ({ page }) => {
  await open(page, { age: 0, rows: [row('10:30', 'in 15 mins')], now: Date.UTC(2026, 11, 13, 3, 15) }); // 10:15 PM
  await page.goto('/'); await toNj(page); await openTrip(page, 'night');
  const hero = page.locator('.bus-check-hero');
  await expect(hero.locator('.bus-check-gate')).toHaveText('Gate 212, door 1');
  await expect(hero.locator('.gate-disagree')).toHaveText('Printed schedule says gate 325. Check the signs.');
});

test('the home list counts to the board time and keeps a bus that is still boarding late', async ({ page }) => {
  const state: State = { age: 0, now: NOW + 18 * 60_000, rows: [row('05:35', 'All Aboard'), row('05:50', 'in 24 mins', '213_2'), row('06:30', '06:30 PM', '214')] }; // 5:38 PM
  await open(page, state);
  await page.goto('/'); await toNj(page);
  const bus = (id: string) => page.locator(`.dep-boards > li[data-trip-instance="${id}@20261212"]`);
  await expect(bus('soon')).toContainText('3 min late');
  await expect(bus('soon')).toHaveAttribute('data-arrival-kind', 'live');
  await expect(bus('late').locator('.dep-min')).toHaveText('In 24 minutes');
  await expect(bus('late').locator('.boarding-clock .dep-time')).toHaveText(/6:02\sPM/);
  await expect(bus('far').locator('.dep-min')).toHaveText('In 52 minutes');
  await expect(bus('far')).not.toHaveAttribute('data-arrival-kind', 'live');
  await expect(page.locator('.dep-boards > li').first()).toHaveAttribute('data-trip-instance', 'soon@20261212');
  // Without the board the timetable is all there is, and the bus past its minute is gone.
  state.rows = [row('07:30', 'in 55 mins')];
  const read = page.waitForResponse('**/v1/pabt-gates'); await page.reload(); await toNj(page); await read;
  await expect(bus('late').locator('.dep-min')).toHaveText('In 12 minutes');
  await expect(bus('soon')).toHaveCount(0);
});

test('another bus, an old board, a cancelled bus and live GPS never show the board countdown', async ({ page }) => {
  const state: State = { age: 0, rows: [row('05:35', 'in 15 mins', '212_1', '165T WESTWOOD VIA TURNPIKE')] };
  await open(page, state);
  const hero = page.locator('.bus-check-hero');
  const again = async () => { const board = page.waitForResponse('**/v1/pabt-gates'); await page.goto('/'); await toNj(page); await openTrip(page, 'soon'); await board; };
  await again();
  await expect(hero).toContainText('Scheduled 5:35 PM');
  await expect(hero.locator('.bus-check-gate')).toHaveCount(0);
  Object.assign(state, { age: 240, rows: [row('05:35', 'in 15 mins')] }); await again();
  await expect(hero).toContainText('Scheduled 5:35 PM');
  await expect(hero.locator('.bus-check-gate')).toHaveCount(0);
  Object.assign(state, { age: 0, gps: true }); await again();
  await expect(hero).toHaveAttribute('data-alive', 'true');
  await expect(hero.locator('.bus-check-gate')).toHaveText('Gate 212, door 1');
  await expect(hero).not.toContainText('Leaves in');
  Object.assign(state, { gps: false, cancelled: true }); await page.goto('/'); await toNj(page); await openTrip(page, 'soon');
  await expect(hero).toContainText('NJ Transit says this bus is cancelled');
  await expect(hero.locator('.bus-check-gate')).toHaveCount(0);
});

for (const [name, place, homebound] of [['Port Authority', { latitude: 40.757, longitude: -73.9903, accuracy: 30 }, true], ['Hoboken', { latitude: 40.7349, longitude: -74.0277, accuracy: 30 }, false]] as const) {
  test(`phone at ${name}: direction buttons ${homebound ? 'hidden, buses home' : 'stay'}`, async ({ page, context }) => {
    await context.grantPermissions(['geolocation']); await context.setGeolocation(place);
    await open(page, { age: 0, rows: [row('05:35', 'in 15 mins')] });
    await page.goto('/');
    const home = page.locator('.dash-homebound'), out = page.locator('.dep-boards > li[data-trip-instance="soon@20261212"]');
    if (homebound) {
      await expect(home).toHaveText(/To New Jersey\s+You're in New York/);
      await expect(page.locator('.dash-dir')).toHaveCount(0);
      await page.getByRole('button', { name: 'Edit my trip' }).click();
      await expect(page.locator('.fav-primary .commute-controls')).toBeVisible();
      await expect(page.locator('.fav-primary .commute-reverse')).toHaveCount(0);
      const start = (sel: string) => page.locator(sel).evaluate(el => el.getBoundingClientRect().left);
      expect(Math.abs(await start('.dash-homebound strong') - await start('.dash-from-text'))).toBeLessThanOrEqual(3);
      await expect(out).toBeVisible();
      // An answer older than five minutes is not reused after another screen: the buttons are back while the phone finds itself.
      await page.getByRole('button', { name: 'Schedules', exact: true }).click();
      await page.evaluate(() => { navigator.geolocation.getCurrentPosition = () => undefined; });
      await page.clock.fastForward(6 * 60_000);
      await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
      await expect(page.locator('.dash-dir')).toHaveCount(2);
      // Location turned off: the buttons return with the direction the rider had.
      await context.clearPermissions();
    }
    await expect(page.getByRole('button', { name: 'To New York' })).toHaveAttribute('aria-pressed', 'true');
    await expect(home).toHaveCount(0);
    await expect(out).toHaveCount(0);
  });
}

test('a late location answer never saves an open leave plan into the other direction; waking up drops an old answer', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await open(page, { age: 0, rows: [row('05:35', 'in 15 mins')] });
  await page.addInitScript(() => {
    const w = window as unknown as { answer?: () => void };
    navigator.geolocation.getCurrentPosition = ok => { w.answer = () => { w.answer = undefined; ok({ coords: { latitude: 40.757, longitude: -73.9903, accuracy: 30 }, timestamp: Date.now() } as GeolocationPosition); }; };
  });
  const answer = async () => { await page.waitForFunction(() => 'answer' in window && !!window.answer); await page.evaluate(() => (window as unknown as { answer: () => void }).answer()); };
  await page.goto('/');
  await page.getByRole('button', { name: 'Edit my trip' }).click();
  await page.getByRole('button', { name: 'Leave by' }).click();
  const walk = page.getByLabel('Minutes to walk to the stop');
  await walk.fill('17');
  await answer();
  await expect(page.locator('.dash-homebound')).toBeVisible();
  await expect(walk).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('arriba.favorites.v1.g2'))).not.toContain('17');
  // A routine recheck keeps the answer on screen while the phone finds itself; one older than that is dropped on waking.
  await page.clock.fastForward(5 * 60_000);
  await expect(page.locator('.dash-homebound')).toBeVisible();
  await page.clock.fastForward(60_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('.dash-dir')).toHaveCount(2);
});
