import { expect, test, type Page, type Route } from '@playwright/test';
// @ts-expect-error plain ESM script without type declarations
import { buildDataset } from '../../scripts/gtfs-lib.mjs';
// @ts-expect-error plain ESM script without type declarations
import { buildRescueSchedule } from '../../scripts/rescue-schedule.mjs';
import AxeBuilder from '@axe-core/playwright';
import { LIVE_PATH_SOURCE, type LivePathReading } from '../../src/domain/livePath';
import { LIVE_TRAINS_SOURCE, type LiveTrainReading } from '../../src/domain/liveTrains';
import { eastOf, HOBOKEN, NEAR, NEXT, PENN, railFixture, SECAUCUS, streetMap } from '../helpers/railFixture';
import { syntheticGtfs } from '../helpers/syntheticGtfs';

const API = 'https://dale-live.test.workers.dev';
const files = syntheticGtfs();
const corridor = buildDataset(files, {
  routeShortNames: ['163', '164', '165', '165T'], splitVariants: true, feedVersion: 'synthetic01',
  source: 'NJ Transit GTFS BUS G2', builtAt: '2026-11-19T10:00:00Z',
});
corridor.meta.realtime = { provider: 'njt-bus-g2' };
const wider = buildRescueSchedule(files, corridor, { builtAt: corridor.meta.builtAt }).schedule;
const walks = {
  v: 1, source: '© OpenStreetMap contributors, ODbL 1.0', osmBase: '2026-11-19T10:00:00Z',
  feedVersion: corridor.meta.feedVersion, maxM: 800, walks: { N30: ['S30', 410], S30: [] },
  at: Object.fromEntries(['N30', 'S30'].map(id => { const s = [...corridor.stops, ...wider.stops].find((x: { id: string }) => x.id === id); return [id, [s.lat, s.lon]]; })),
};

test.use({ serviceWorkers: 'block' });

async function openRescue(page: Page, serveWalks: (route: Route) => Promise<void>, { from = 'S5', lang = 'en', clock = '', pinned = true } = {}) {
  let requests = 0;
  await page.addInitScript(({ from, lang }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([
      { id: 'home', label: 'Home', fromStopId: from, toStopId: 'S30', routeIds: [] },
    ]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
  }, { from, lang });
  await page.route(API + '/v1/geometry?**', r => r.abort('failed'));
  await page.route(API + '/v1/departures?**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: corridor }));
  await page.route(API + '/v1/schedule?**', r => r.fulfill({ json: wider }));
  await page.route('**/data/walks.json', r => { requests++; return serveWalks(r); });
  if (clock) await page.clock.setFixedTime(clock);
  await page.goto(pinned && !clock ? '/?now=2026-11-19T18:00' : '/');
  const chip = page.locator('.rescue-chip').first();
  await expect(chip).toBeVisible();
  expect(requests).toBe(0);
  const response = page.waitForResponse('**/data/walks.json');
  await chip.click();
  await (await response).finished();
  expect(requests).toBe(1);
  return page.locator('.rescue');
}

test('Get me home shows the mapped walk from the drop-off stop', async ({ page }) => {
  const rescue = await openRescue(page, r => r.fulfill({ json: walks }));
  // The walk is part of the trip: the row says when the rider is home, not only when the bus gets there.
  await expect(rescue).toContainText(/arrives ~7:00 PM at Side St Near 30 St\s*then 6\smin walk to your stop \(0\.3\smi\), home about 7:06\sPM/);
  await expect(rescue).toContainText('Walks near home follow mapped streets and paths (OpenStreetMap), not checked on the ground.');
});

test('Get me home shows no distance when walks.json is missing', async ({ page }) => {
  const rescue = await openRescue(page, r => r.fulfill({ status: 404 }));
  await expect(rescue).toContainText('at Side St Near 30 StNear your stop, walk time unknown');
  await expect(rescue).toContainText('Dale! has no walking distances near this stop right now.');
});

const home = { lat: walks.at.S30![0], lon: walks.at.S30![1] };
const near = eastOf(home, 1_000), next = eastOf(home, 3_000);
/** The mapped walk from Near is a little longer than the drive; Next is too far to walk. */
const stationWalks = { ...walks, stations: { maxM: 1610, at: { Near: [near.lat, near.lon], Next: [next.lat, next.lon] }, walks: { Near: ['S30', 1_040], Next: [] } } };
const rail = railFixture(near, next, '20261119', [
  { number: 'missed', calls: [[PENN, 1_089], [NEAR, 1_120]] },
  { number: 'direct', calls: [[PENN, 1_095], [NEAR, 1_130], [NEXT, 1_135]] },
  { number: 'feeder', line: 'NEC', calls: [[PENN, 1_100], [SECAUCUS, 1_110]] },
  { number: 'onward', calls: [[SECAUCUS, 1_113], [NEXT, 1_140]] },
]);
const trainWords = {
  en: { at: '6:15 PM', train: 'Train', leaves: 'Train leaves New York Penn', by: 'Leave Port Authority by 6:05 PM, 10 min walk to Penn', near: 'arrives 6:50 PM at Near station',
    walk: 'then 13 min walk to your stop (0.6 mi), home about 7:03 PM', change: 'Tight: 3 min to change trains at Secaucus', onward: 'Pascack Valley Line leaves 6:33 PM',
    next: 'arrives 7:00 PM at Next station', car: /then \d+\smin by car to your stop \(1\.9\smi\), home about 7:0\d\sPM/,
    roads: 'timed without live traffic (© OpenStreetMap, Nov 19, 2026).' },
  es: { at: '6:15 p. m.', train: 'Tren', leaves: 'El tren sale de New York Penn', by: 'Sal de Port Authority a más tardar a las 6:05 p. m., 10 min a pie hasta Penn', near: 'llega a las 6:50 p. m. a la estación de Near',
    walk: 'luego 13 min a pie hasta tu parada (0.6 mi), en casa cerca de las 7:03 p. m.', change: 'Poco tiempo: 3 min para cambiar de tren en Secaucus', onward: 'Pascack Valley Line sale a las 6:33 p. m.',
    next: 'llega a las 7:00 p. m. a la estación de Next', car: /luego \d+\smin en auto hasta tu parada \(1\.9\smi\), en casa cerca de las 7:0\d\sp\.\sm\./,
    roads: 'no incluyen tráfico en vivo (© OpenStreetMap, 19 nov 2026).' },
};

for (const lang of ['en', 'es'] as const) test(`${lang} Get me home from the Port Authority lists the trains that can still be caught`, async ({ page }) => {
  const r = trainWords[lang];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: rail }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', lang });
  const trains = rescue.locator('.train-dep');
  await expect(trains).toHaveCount(2);
  await expect(trains.nth(0)).toContainText(r.at);
  for (const text of [r.leaves, r.by, r.near, r.walk]) await expect(trains.nth(0)).toContainText(text);
  for (const text of [r.change, r.onward, r.next, r.car]) await expect(trains.nth(1)).toContainText(text);
  await expect(trains.locator('.route-badge')).toHaveText([r.train, r.train]);
  // The train to look for at Penn comes first; the line that goes on home is named at the change.
  await expect(trains.nth(1).locator('.train-line')).toHaveText(['Northeast Corridor', 'Pascack Valley Line']);
  await expect(rescue).toContainText(r.roads);
  for (const size of ['100%', '130%']) {
    await page.addStyleTag({ content: `html { font-size: ${size}; }` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    const { violations } = await new AxeBuilder({ page }).include('.rescue').withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(violations).toEqual([]);
  }
});

test('a train goes as soon as its leave-by time has passed, not at the next minute', async ({ page }) => {
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: rail }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', clock: '2026-11-19T18:05:20-05:00' });
  await expect(rescue.locator('.train-dep')).toHaveCount(1);
  await expect(rescue.locator('.train-dep')).toContainText('6:20 PM');
});

test('Get me home adds a late departure and a later home time when the train feed answers', async ({ page }) => {
  const now = '2026-11-19T18:00:00-05:00', feedAt = Date.parse(now);
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: {
    ...rail, trips: rail.trips.map(train => train.trainNumber === 'direct' ? { ...train, trainNumber: '00105' } : train),
  } }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const answer: LiveTrainReading = { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: feedAt, feedAt, state: 'live',
    trains: [{ n: '105', d: '20261119', s: [['penn', 1_200, 300], ['near', 3_600, 600]] }] };
  await page.route(API + '/v1/trains', async route => {
    await wait;
    await route.fulfill({ json: answer, headers: { 'access-control-allow-origin': '*' } });
  });
  try {
    const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', clock: now });
    const cards = rescue.locator('.train-dep'), card = cards.filter({ hasText: trainWords.en.by });
    const age = rescue.getByText('Live train times from NJ Transit, less than a minute ago', { exact: true });
    await expect(card).toContainText(trainWords.en.walk);
    await expect(card).toContainText(trainWords.en.near);
    await expect(age).toHaveCount(0);
    release();
    await expect(card).toContainText(/6:15 PM\s*5\smin late, 6:20 PM/);
    await expect(card).toContainText('arrives 7:00 PM at Near station');
    await expect(card).toContainText('home about 7:13 PM');
    await expect(card).toContainText(trainWords.en.by);
    await expect(cards.first()).toContainText(trainWords.en.by);
    await expect(age).toHaveCount(1);
  } finally {
    release();
  }
});

for (const { name, calls, by, leaves, arrives } of [
  { name: 'an early train moves the leave-by time up', calls: [['penn', 720, -180], ['near', 2_820, -180]], by: '6:02 PM', leaves: /6:12 PM\s*3\smin early/, arrives: 'arrives 6:47 PM at Near station' },
  { name: 'a late train with no live arrival arrives as late as it left', calls: [['penn', 3_300, 2_400], ['near', null, null]], by: '6:05 PM', leaves: /6:15 PM\s*40\smin late, 6:55 PM/, arrives: 'arrives 7:30 PM at Near station' },
] satisfies { name: string; calls: LiveTrainReading['trains'][number]['s']; by: string; leaves: RegExp; arrives: string }[]) {
  test(`Get me home: ${name}`, async ({ page }) => {
    const now = '2026-11-19T18:00:00-05:00', feedAt = Date.parse(now);
    await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, '20261119', [{ number: '105', calls: [[PENN, 1_095], [NEAR, 1_130]] }]) }));
    await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
    await page.route(API + '/v1/trains', route => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { v: 1, source: LIVE_TRAINS_SOURCE,
      receivedAt: feedAt, feedAt, state: 'live', trains: [{ n: '105', d: '20261119', s: calls }] } satisfies LiveTrainReading }));
    const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', clock: now }), card = rescue.locator('.train-dep');
    await expect(card).toContainText(leaves);
    await expect(card).toContainText(`Leave Port Authority by ${by}`);
    await expect(card).toContainText(arrives);
  });
}

test('Get me home moves a train down as soon as its connection is missed, not at the next minute', async ({ page }) => {
  const now = '2026-11-19T18:00:00-05:00', feedAt = Date.parse(now);
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, '20261119', [
    { number: '201', line: 'NEC', calls: [[PENN, 1_095], [SECAUCUS, 1_105]] }, { number: '202', calls: [[SECAUCUS, 1_113], [NEAR, 1_125]] },
    { number: '203', calls: [[PENN, 1_100], [NEAR, 1_140]] },
  ]) }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route(API + '/v1/trains', async route => {
    await wait;
    await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: feedAt, feedAt, state: 'live',
      trains: [{ n: '201', d: '20261119', s: [['penn', 900, 0], ['upper', 2_100, 600]] }] } satisfies LiveTrainReading });
  });
  try {
    const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', clock: now }), cards = rescue.locator('.train-dep');
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('6:15 PM');
    release();
    // The clock stands still at 6:00: only the live answer moves the card.
    await expect(cards.first()).toContainText('6:20 PM');
    await expect(cards.last()).toContainText('6:15 PM');
  } finally {
    release();
  }
});

test('Get me home lists the next train when the first three run early and are gone', async ({ page }) => {
  const now = '2026-11-19T18:00:00-05:00', feedAt = Date.parse(now);
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, '20261119', [
    { number: '101', calls: [[PENN, 1_091], [NEAR, 1_120]] }, { number: '102', calls: [[PENN, 1_092], [NEAR, 1_121]] },
    { number: '103', calls: [[PENN, 1_093], [NEAR, 1_122]] }, { number: '104', calls: [[PENN, 1_100], [NEAR, 1_130]] },
  ]) }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  let early = false;
  await page.route(API + '/v1/trains', async route => {
    await expect.poll(() => early).toBe(true);
    await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: feedAt, feedAt, state: 'live',
      trains: ['101', '102', '103'].map((n, i) => ({ n, d: '20261119', s: [['penn', (11 + i) * 60 - 240, -240]] })) } satisfies LiveTrainReading });
  });
  const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', clock: now }), cards = rescue.locator('.train-dep');
  await expect(cards).toHaveCount(3);
  await expect(cards.filter({ hasText: '6:20 PM' })).toHaveCount(0);
  early = true;
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('6:20 PM');
});

for (const lang of ['en', 'es'] as const) {
  test(`Get me home marks cancelled trains and lists the next ones (${lang})`, async ({ page }) => {
    const now = '2026-11-19T18:00:00-05:00', feedAt = Date.parse(now), d = '20261119';
    await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, d, [
      { number: '101', calls: [[PENN, 1_092], [NEAR, 1_120]] }, { number: '102', calls: [[PENN, 1_097], [NEAR, 1_125]] },
      { number: '103', calls: [[PENN, 1_102], [NEAR, 1_130], [NEXT, 1_136]] }, { number: '104', calls: [[PENN, 1_107], [NEAR, 1_140]] },
    ]) }));
    await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    await page.route(API + '/v1/trains', async route => {
      await wait;
      await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: feedAt, feedAt, state: 'live', trains: [
        { n: '101', d, s: [], x: true }, { n: '102', d, s: [['penn', 1_020, 0], ['near', null, null, true]] }, { n: '103', d, s: [['penn', 1_440, 120], ['near', null, null]] },
      ] } satisfies LiveTrainReading });
    });
    const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', clock: now, lang });
    const cards = rescue.locator('div.train-dep'), off = rescue.locator('.train-off');
    await expect(cards).toHaveCount(3);
    await expect(off).toHaveCount(0);
    release();
    await expect(off).toHaveText(lang === 'en'
      ? [/^Pascack Valley Line Cancelled by NJ\sTransit: 6:12\sPM train$/, /^Pascack Valley Line Not stopping at Near \(NJ\sTransit\): 6:17\sPM train$/]
      : [/^Pascack Valley Line NJ\sTransit canceló el tren de las 6:12\sp\.\sm\.$/, /^Pascack Valley Line No para en Near \(NJ\sTransit\): tren de las 6:17\sp\.\sm\.$/]);
    // The two that can be taken stay, the late one with its live time, and each cancelled one keeps its place by time.
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('6:24');
    expect(await rescue.locator('.train-dep').evaluateAll(all => all.map(row => row.tagName))).toEqual(['LI', 'LI', 'DIV', 'DIV']);
    await page.locator('.rescue-list').first().screenshot({ path: `test-results/train-off-home-${lang}.png` });
    expect((await new AxeBuilder({ page }).include('.rescue-list').analyze()).violations).toEqual([]);
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.locator('.rescue-list').first().screenshot({ path: `test-results/train-off-home-large-${lang}.png` });
  });
}

test('a station with no measured walk to the stop is a drive, never a walk timed along the road', async ({ page }) => {
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: rail }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  const rescue = await openRescue(page, route => route.fulfill({ json: walks }), { from: 'S0' });
  await expect(rescue.locator('.train-dep').first()).toContainText(/arrives 6:50\sPM at Near station\s*then \d+\smin by car to your stop \(0\.6\smi\)/);
  await expect(rescue).toContainText('timed without live traffic (©\u00a0OpenStreetMap, Nov 30, 2026).');
});

test('a bus to a stop near home that gets the rider home sooner stays above a later train', async ({ page }) => {
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, '20261119', [{ number: 'late', calls: [[PENN, 1_110], [NEAR, 1_260]] }]) }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  const rescue = await openRescue(page, route => route.fulfill({ json: walks }), { from: 'S0' });
  await expect(rescue.locator('.train-dep')).toHaveCount(1);
  const rows = await rescue.locator('li').allTextContents();
  const bus = rows.findIndex(text => text.includes('Side St Near 30 St')), train = rows.findIndex(text => text.includes('Train leaves New York Penn'));
  expect(bus).toBeGreaterThanOrEqual(0);
  expect(train).toBeGreaterThan(bus);
});

test('Get me home says when the train timetable does not cover the day, and adds no trains from other stops', async ({ page }) => {
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, '20261230', [{ number: 'later', calls: [[PENN, 1_095], [NEAR, 1_130]] }]) }));
  const rescue = await openRescue(page, route => route.fulfill({ json: walks }), { from: 'S0' });
  await expect(rescue).toContainText('Trains are not shown: Dale!’s train timetable does not cover this day.');
  await expect(rescue.locator('.train-dep')).toHaveCount(0);
  const elsewhere = await page.context().newPage();
  let asked = 0;
  await page.context().unroute('**/data/rail.json');
  await page.context().route('**/data/rail.json', route => { asked++; return route.fulfill({ json: rail }); });
  await expect(await openRescue(elsewhere, route => route.fulfill({ json: walks }))).toContainText('Side St Near 30 St');
  await expect(elsewhere.locator('.train-dep')).toHaveCount(0);
  expect(asked).toBe(0);
});

const pathRail = railFixture(near, next, '20261119', [
  { number: 'hoboken-home', calls: [[HOBOKEN, 1_142], [NEAR, 1_170]] },
]);

for (const live of [true, false]) test(`Get me home keeps a folded PATH choice with ${live ? 'live times' : 'the usual gap'}`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const now = Date.parse('2026-11-19T18:00:00-05:00');
  await page.clock.install({ time: now });
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: pathRail }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  const reading: LivePathReading = { v: 1, source: LIVE_PATH_SOURCE, state: 'live', receivedAt: now, trains: [
    { station: '33S', direction: 'NJ', target: 'HOB', viaHoboken: false, expectedAt: now / 1_000 + 37 * 60, at: now / 1_000 },
  ] };
  const headers = { 'access-control-allow-origin': '*' };
  await page.route(API + '/v1/path', route => live ? route.fulfill({ json: reading, headers }) : route.fulfill({ status: 503, headers }));
  const response = page.waitForResponse(API + '/v1/path');
  const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', pinned: false });
  const details = rescue.locator('.rescue-list + details.path-trip'), summary = details.locator('summary');
  const walk = details.getByText('15 min walk from Port Authority to PATH at 33rd St (0.7 mi)');
  await expect(summary).toContainText('PATH: leave by 6:08 PM, home about 7:43 PM');
  await expect(details).toHaveJSProperty('open', false);
  await expect(walk).toBeHidden();
  await page.addStyleTag({ content: 'html { font-size: 160%; }' });
  expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await summary.press('Enter');
  await expect(walk).toBeVisible();
  await (await response).finished();
  await page.clock.fastForward(60_000);
  await expect(details).toHaveJSProperty('open', true);
  await expect(summary).toBeFocused();
  if (live) {
    await expect(summary).toContainText('leave by 6:22 PM');
    await expect(details).toContainText('PATH to Hoboken at 6:37 PM, about 16 min');
    await expect(details).toContainText(/PATH times from the Port Authority, \d+\smin ago/);
    await expect(details).toContainText('8+ min to change, train leaves Hoboken 7:02 PM');
    await expect(details.locator('.train-line')).toHaveText('Pascack Valley Line');
  } else {
    await expect(details).toContainText('PATH to Hoboken about every 10 min, about 21 min ride');
    await expect(details).toContainText('not live (from Dec 17 to 23, 2026).');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('Get me home shows a PATH choice only a live PATH train can make', async ({ page }) => {
  const now = Date.parse('2026-11-19T18:00:00-05:00');
  await page.clock.install({ time: now });
  await page.context().route('**/data/rail.json', route => route.fulfill({ json: railFixture(near, next, '20261119', [
    { number: 'last-one', calls: [[HOBOKEN, 1_124], [NEAR, 1_152]] },
  ]) }));
  await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: streetMap(home, 3_500), contentType: 'application/octet-stream' }));
  await page.route(API + '/v1/path', route => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { v: 1, source: LIVE_PATH_SOURCE, state: 'live', receivedAt: now, trains: [
    { station: '33S', direction: 'NJ', target: 'HOB', viaHoboken: false, expectedAt: now / 1_000 + 19 * 60, at: now / 1_000 },
  ] } satisfies LivePathReading }));
  const response = page.waitForResponse(API + '/v1/path');
  const rescue = await openRescue(page, route => route.fulfill({ json: stationWalks }), { from: 'S0', pinned: false });
  // With the usual gap the rider would miss the 6:44 train by minutes.
  await (await response).finished();
  await page.clock.fastForward(60_000);
  await expect(rescue.locator('details.path-trip summary')).toContainText('PATH: leave by 6:04 PM');
});

test('Get me home in demo has no PATH line or rail requests', async ({ page }) => {
  const requests: string[] = [];
  await page.route(/\/v1\/(path|trains)$|\/data\/rail\.json$/, route => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(() => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([
      { id: 'demo-home', label: 'Demo home', fromStopId: 'PABT', toStopId: 'D1', routeIds: ['R165'] },
    ]));
  });
  await page.goto('/?demo=1&now=2026-11-19T18:00');
  await expect(page.locator('.demo-banner')).toBeVisible();
  await page.getByRole('button', { name: 'Get me the fuck home now!', exact: true }).click();
  await expect(page.locator('.rescue')).toBeVisible();
  await expect(page.locator('.path-trip')).toHaveCount(0);
  expect(requests).toEqual([]);
});
