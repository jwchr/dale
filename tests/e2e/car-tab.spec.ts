import AxeBuilder from '@axe-core/playwright';
import { devices, expect, test, type Page } from '@playwright/test';
import type { CrossingKey, ForecastResponse, Guess } from '../../src/domain/crossingForecast';
import type { LatestItem, LatestResponse } from '../../src/domain/latestReadings';
import { ROAD_AHEAD_PATH, stretchMeters, type RoadAheadAnswer, type RoadLeg, type RoadSide } from '../../src/domain/roadAhead';
import { carStrings } from '../../src/ui/carStrings';
import { strings, type Lang } from '../../src/ui/i18n';

const api = 'https://dale-live.test.workers.dev', cors = { 'access-control-allow-origin': '*' };
const now = Date.parse('2026-11-04T12:50:00Z'); // Wednesday, 7:50 AM Eastern
const time = (crossingDisplayName: string, travelDirection: string, routeTravelTime: number, more: LatestItem = {}): LatestItem =>
  ({ crossingDisplayName, travelDirection, routeTravelTime, routeTravelTimeHist: 15, routeSpeed: 9, timeStamp: '7:48 AM', isDataAvailable: true, isCrossingClosed: false, ...more });
const latest = (upper = 50, backup = false): LatestResponse => {
  const source = (name: string, items: LatestItem[]) => ({ name, group: 'crossings' as const, agency: 'x', receivedAt: now - 60_000, items });
  return { v: 1, at: now, sources: [
    source('crossingTimes', [time('George Washington Bridge', 'ToNY', upper, { facilityModifier: 'Upper' }), time('George Washington Bridge', 'ToNY', 33, { facilityModifier: 'Lower' }),
      time('George Washington Bridge', 'ToNJ', 12, { facilityModifier: 'Upper', routeSpeed: 45 }), time('George Washington Bridge', 'ToNJ', 11, { facilityModifier: 'Lower', routeSpeed: 45 }),
      time('Lincoln Tunnel', 'ToNY', 43, { timeStamp: '7:46 AM' }), time('Holland Tunnel', 'ToNY', 9, { isCrossingClosed: true })]),
    source('activeIncidents', []), source('activeCongestion', backup ? [{ title: 'I-95 northbound : Delays', pubDate: 'Wed, 04 Nov 2026 07:30:00 EST',
      description: 'NJ DOT - STMC: Delays on I-95 local lanes northbound North of Exit 69 - I-80 (Teaneck Twp) to George Washington Bridge (Fort Lee) all lanes open to traffic 3 mile delay due to volume' }] : []), source('activeConstruction', []), source('crossingAlerts', []),
  ] };
};
/** Usually 15 minutes, 40 from 8 to 9 AM on Wednesdays, too few Saturdays for a range, and nothing known about Sundays. */
const forecast = (): ForecastResponse => {
  const week = Array.from({ length: 7 }, (_, weekday) => Array.from({ length: 288 }, (_, slot): Guess | null => weekday === 6 ? null : weekday === 5 ? [15, 15, 15] : weekday === 2 && slot >= 96 && slot < 108 ? [30, 40, 60] : [12, 15, 20]));
  const crossings = Object.fromEntries((['upper', 'lower', 'lincoln', 'holland'] as const).flatMap(id => (['ToNY', 'ToNJ'] as const).map(way => [`${id}-${way}` as CrossingKey, week])));
  return { v: 2, at: now, from: '20261007', to: '20261103', dates: 26, crossings };
};
/** Each roadway at one speed, against its usual 30 mph: 12 miles take 25 minutes at 30 and 49 at 15. */
const legs = (side: RoadSide, mph: number): RoadLeg[] => stretchMeters(side).map(m => [Math.round(m), Math.round(m / mph * 2.23694), Math.round(m / 30 * 2.23694)]);
const traffic = (local: number, express: number): RoadAheadAnswer => ({ v: 1, at: now, local: legs('local', local), express: legs('express', express) });
test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 820 }, serviceWorkers: 'block' });

async function openCar(page: Page, { lang = 'en' as Lang, at = '2026-11-04T07:50', guess = 200, times = 200, speeds = 200 } = {}) {
  await page.addInitScript(lang => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' })), lang);
  await page.route(api + '/**', route => route.fulfill({ status: 503, headers: cors, json: {} }));
  await page.route(api + '/v1/latest', route => route.fulfill({ status: times, headers: cors, json: latest() }));
  await page.route(api + '/v2/crossing-forecast', route => route.fulfill({ status: guess, headers: cors, json: forecast() }));
  await page.route(api + ROAD_AHEAD_PATH, route => route.fulfill({ status: speeds, headers: cors, json: traffic(30, 15) }));
  await page.goto(`/?printed=1&now=${at}`);
  await page.getByRole('navigation', { name: strings[lang].journey.compare }).getByRole('button', { name: strings[lang].journey.carMode, exact: true }).click();
  await expect(page.locator(times === 200 ? '.car-signs' : '.car-cameras')).toBeVisible();
}
const minutes = (page: Page, line = 0) => page.locator('.car-reads > div').nth(line), picked = (page: Page) => page.locator('.car-picked');

for (const lang of ['en', 'es'] as const) test(`the bridge, the hours ahead, the drive and the tunnels, both ways (${lang})`, async ({ page }) => {
  const s = carStrings[lang];
  await openCar(page, { lang });
  const signs = page.locator('.car-level'), lincoln = page.locator('.car-sign').nth(1);
  // The bridge and the Lincoln share the top row, half each.
  const [left, right] = await page.locator('.car-sign').evaluateAll(all => all.map(one => one.getBoundingClientRect()));
  expect([right!.top - left!.top, right!.width - left!.width, right!.height - left!.height].map(Math.round)).toEqual([0, 0, 0]);
  expect(right!.left).toBeGreaterThan(left!.right);
  await expect(lincoln).toContainText('43');
  await expect(lincoln).toContainText(s.lincolnNote.ToNY);
  await expect(signs.first()).toContainText('50');
  await expect(signs.nth(1)).toContainText(s.faster);
  await expect(signs.nth(1)).toContainText('33');
  await expect(page.getByText(s.clear.ToNY)).toBeVisible();
  await expect(page.locator('.car-tunnels')).toContainText(s.closed);
  // Only a time that differs from the one at the top is repeated.
  await expect(lincoln).toContainText('7:46');
  await expect(signs.first()).not.toContainText('7:48');
  // The graph starts at the live times. At 8 AM the upper level leans up from its usual 40, as it runs 35 over its usual right now; the evening does not.
  const slider = page.getByRole('slider', { name: s.aheadPick });
  const clock = (time: string) => `${time} ${lang === 'en' ? 'AM' : 'a.m.'}`;
  await expect(picked(page)).toHaveText(clock('7:50'));
  await expect(minutes(page)).toContainText('50 min');
  await expect(minutes(page, 1)).toContainText('33 min');
  await page.getByRole('button', { name: s.later }).click();
  await page.getByRole('button', { name: s.later }).click();
  await expect(picked(page)).toHaveText(clock('8:00'));
  await expect(minutes(page)).toHaveText(`${s.upper}71 min${s.between(61, 91)}`);
  await page.getByRole('button', { name: s.earlier }).click();
  await expect(picked(page)).toHaveText(clock('7:55'));
  await slider.press('End');
  await expect(slider).toHaveAttribute('aria-valuetext', new RegExp(`11:55.*${s.upper}: 15 min, ${s.between(12, 20)}\\. ${s.lower}: 15 min`));
  await expect(page.getByRole('button', { name: s.later })).toBeDisabled();
  await expect(page.locator('.car-best')).toContainText(s.slowest(clock('8:00'), 71, s.on.upper));
  // The road from the air: the local is the pick, both roadways are drawn, and its lanes are named.
  const road = page.locator('.road-ahead'), sides = road.locator('.road-sides > div');
  await expect(road.locator('.road-verdict')).toHaveText(s.road.verdict.usual);
  await expect(sides.first()).toHaveAttribute('data-pick', 'true');
  await expect(sides.first()).toContainText(s.road.sides.local);
  await expect(sides.first()).toContainText('25 min');
  await expect(sides.nth(1)).toContainText(/4[89] min/);
  await expect(road.locator('.road-photo svg g')).toHaveCount(2);
  // It is the road into the city, so the way home never shows it.
  await page.getByRole('button', { name: s.toNJ }).click();
  await expect(road).toHaveCount(0);
  await page.getByRole('button', { name: s.toNY }).click();
  await expect(road.locator('.road-lanes [data-pick="true"]')).toHaveText([s.road.lane.local, s.road.lane.local].map(name => '↑' + name));
  await expect(road.locator('.road-first')).toContainText(s.road.picks.local[0]![1]);
  await expect(page.getByText(s.aheadNote(lang === 'en' ? 'Oct 7' : '7 oct'))).toBeVisible();
  await expect(page.locator('.car-backup')).toHaveCount(0);
  // The city's own camera page, at pictures of the bridge. Nothing about the rider goes with it.
  const cameras = page.getByRole('link', { name: s.cameras });
  await expect(cameras).toHaveAttribute('href', /^https:\/\/webcams\.nyctmc\.org\/map\?cameras=[0-9a-f-]{36}(,[0-9a-f-]{36}){3}$/);
  await expect(cameras).toHaveAttribute('target', '_blank');
  await expect(cameras).toHaveAttribute('rel', 'noreferrer');
  await expect(page.locator('.car-links a')).toHaveCount(2);
  for (const href of await page.locator('.car-links a').evaluateAll(links => links.map(link => (link as HTMLAnchorElement).href))) {
    expect(href).toMatch(/^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&travelmode=driving&destination=.*&waypoints=George\+Washington\+Bridge$/);
    expect(href).not.toContain('origin='); // Google uses the phone's own location; Dale never puts one in the address.
  }
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
    for (const box of await page.locator('.car-tab button, .car-links a, .car-cameras').evaluateAll(all => all.map(one => one.getBoundingClientRect().height))) expect(box).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole('button', { name: s.toNJ }).click();
  await expect(signs.first()).toContainText('12');
  await expect(road).toHaveCount(0);
  await expect(page.getByText(s.clear.ToNJ)).toBeVisible();
  await expect(page.locator('.car-links a')).toHaveCount(1);
  await expect(cameras).toBeVisible();
  await page.getByRole('button', { name: strings[lang].findStop, exact: true }).click();
  await expect(signs).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('button', { name: s.toNJ })).toHaveAttribute('aria-pressed', 'true');
});

test('a bad day says to stay home, with what is in the way numbered on the photo', async ({ page }) => {
  await openCar(page);
  const bad = latest(50, true);
  const crash = (title: string, exit: string, point: string): LatestItem => ({ title, point, pubDate: 'Wed, 04 Nov 2026 07:20:00 EST', description: `NJ DOT - STMC: Crash on ${title.split(' :')[0]} ${exit} 2 Right lanes of 4 lanes closed` });
  bad.sources.find(({ name }) => name === 'activeIncidents')!.items = [crash('I-95 northbound : Crash', 'North of Exit 69 - I-80 (Teaneck Twp)', '40.8600 -74.0000'), crash('I-80 eastbound : Crash', 'at Exit 53 - NJ 23 (Wayne Twp)', '40.9000 -74.6000')];
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: bad }));
  await page.route(api + ROAD_AHEAD_PATH, route => route.fulfill({ headers: cors, json: traffic(8, 8) }));
  await page.locator('.car-refresh').click();
  const s = carStrings.en.road, road = page.locator('.road-ahead');
  await expect(road.locator('.road-verdict')).toHaveText(s.verdict.dont);
  // Only a place inside the photo gets a pin, and its number is on its report too.
  await expect(road.locator('.road-photo .road-pin')).toHaveText(['1']);
  await expect(road.locator('.car-reports li').filter({ has: page.locator('.road-pin') })).toContainText('2 Right lanes of 4 lanes closed');
});

test('with the lower level closed the pick and its lanes are the upper level, and both closed is the end of it', async ({ page }) => {
  await openCar(page, { at: '2026-11-04T07:50' });
  const s = carStrings.en, road = page.locator('.road-ahead'), sides = road.locator('.road-sides > div');
  const close = async (what: string, until = '10am') => {
    const night = latest();
    night.sources.find(({ name }) => name === 'crossingAlerts')!.items = [{ SentMessage: `The GWB${what} to NY is closed until ${until} for roadwork.`, SentDate: '11/04/2026', SentTime: '12:30:00', state: 'Open' }];
    await page.unroute(api + '/v1/latest');
    await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: night }));
    await page.locator('.car-refresh').click();
  };
  await close(' Lower');
  await expect(road.locator('.road-shut')).toHaveText(`${s.road.shut.local}: ${s.road.instead.local}`);
  await expect(sides.first()).toContainText(s.closed);
  // It opens again at 10 AM, so the graph keeps its usual hours.
  await expect(page.locator('.car-plot [data-line="1"] path').first()).toBeAttached();
  await expect(sides.nth(1)).toHaveAttribute('data-pick', 'true');
  await expect(road.locator('.road-photo svg g')).toHaveCount(1);
  await expect(road.locator('.road-first')).toContainText(s.road.picks.express[0]![1]);
  // Until 5 AM is tomorrow, so nothing of today's graph is left for it.
  await close(' Lower', '5am');
  await expect(page.locator('.car-plot [data-line="1"] path')).toHaveCount(0);
  await close('');
  await expect(road.locator('.road-shut')).toHaveText(s.road.shut.both);
  await expect(road.locator('.road-verdict')).toHaveCount(0);
  await expect(road.locator('[data-pick="true"], .road-lanes')).toHaveCount(0);
});

test('a level known to be closed stays closed when nothing is known about the other', async ({ page }) => {
  await openCar(page);
  const s = carStrings.en, road = page.locator('.road-ahead'), half = latest();
  half.sources = half.sources.filter(({ name }) => name !== 'crossingAlerts');
  const items = half.sources.find(({ name }) => name === 'crossingTimes')!.items;
  half.sources.find(({ name }) => name === 'crossingTimes')!.items = items.filter(item => !(item.travelDirection === 'ToNY' && item.facilityModifier === 'Upper'))
    .map(item => item.travelDirection === 'ToNY' && item.facilityModifier === 'Lower' ? { ...item, isCrossingClosed: true } : item);
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: half }));
  await page.locator('.car-refresh').click();
  await expect(road.locator('.road-sides > div').first()).toContainText(s.closed);
  await expect(road.locator('.road-photo svg g')).toHaveCount(1);
  // Nor does it send anyone to the level it knows nothing about.
  await expect(road.locator('.road-shut')).toHaveText(s.road.shut.local);
  await expect(road.getByText(s.road.noClosures)).toBeVisible();
  await expect(road.locator('[data-pick="true"], .road-lanes, .road-verdict')).toHaveCount(0);
});

test('a road TomTom says is closed is never the pick, though the bridge is open', async ({ page }) => {
  await openCar(page);
  const s = carStrings.en, road = page.locator('.road-ahead'), sides = road.locator('.road-sides > div');
  await page.route(api + ROAD_AHEAD_PATH, route => route.fulfill({ headers: cors, json: { ...traffic(30, 30), local: 'closed' } }));
  await page.locator('.car-refresh').click();
  await expect(road.locator('.road-shut')).toHaveText(`${s.road.lanesShut.local}: ${s.road.instead.local}`);
  await expect(sides.first()).toContainText(s.closed);
  await expect(sides.nth(1)).toHaveAttribute('data-pick', 'true');
  await expect(road.locator('.road-photo svg g')).toHaveCount(1);
});

test('without the live traffic the photo, the reports and the lanes stay', async ({ page }) => {
  await openCar(page, { speeds: 503 });
  const s = carStrings.en, road = page.locator('.road-ahead');
  await expect(road.getByText(s.road.failed)).toBeVisible();
  await expect(road.locator('.road-photo img')).toBeVisible();
  await expect(road.locator('.road-strip')).toHaveCount(0);
  await expect(road.locator('.road-picks')).toBeVisible();
  await expect(road.getByText(s.clear.ToNY)).toBeVisible();
});

test('a posted backup shows with the bridge and leads to its details', async ({ page }) => {
  await openCar(page);
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: latest(50, true) }));
  await page.locator('.car-refresh').click();
  const link = page.locator('.car-backup');
  await expect(link).toContainText('I-95 3 mile backup, local lanes');
  await link.click();
  await expect(page.locator('#car-way')).toBeInViewport();
  await expect(page.locator('.car-reports li')).toContainText('North of Exit 69 - I-80 (Teaneck Twp) to George Washington Bridge (Fort Lee)');
});

test('another day shows its usual hours, and a day with nothing saved says so', async ({ page }) => {
  await openCar(page);
  // The Holland is closed right now: today's graph leaves it out and says Closed, and another day keeps its usual hours.
  await page.locator('.car-pair').getByRole('button', { name: 'Tunnels', exact: true }).click();
  await expect(minutes(page, 1)).toHaveText('Holland TunnelClosed');
  await expect(page.locator('.car-plot [data-line="0"] path').first()).toBeAttached();
  await expect(page.locator('.car-plot [data-line="1"] path')).toHaveCount(0);
  expect((await page.locator('.car-best').allInnerTexts()).join(' ')).not.toContain('Holland');
  await page.getByRole('button', { name: 'Thursday', exact: true }).click();
  await expect(minutes(page, 1)).toHaveText('Holland Tunnel15 minLikely 12 to 20');
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await page.locator('.car-pair').getByRole('button', { name: 'GW Bridge', exact: true }).click();
  await page.getByRole('button', { name: 'Thursday', exact: true }).click();
  await expect(picked(page)).toHaveText('8:00 AM');
  await expect(minutes(page)).toHaveText('Upper level15 minLikely 12 to 20');
  await expect(page.getByText(carStrings.en.aheadRange)).toBeVisible();
  await page.getByRole('button', { name: 'Saturday', exact: true }).click();
  await expect(minutes(page)).toHaveText(/^Upper level15 min\s*$/);
  await expect(page.getByText(carStrings.en.aheadRange)).toHaveCount(0);
  await expect(page.getByText(carStrings.en.aheadPlain)).toBeVisible();
  await page.getByRole('button', { name: 'Tunnels', exact: true }).click();
  await expect(minutes(page)).toContainText('Lincoln Tunnel');
  await page.getByRole('button', { name: 'Sunday', exact: true }).click();
  await expect(page.getByText(carStrings.en.aheadNone)).toBeVisible();
});

test('a day around a holiday shows the holiday days instead of an ordinary one, and the other days stay usual', async ({ page }) => {
  const day = (guess: Guess) => Array<Guess>(288).fill(guess), keys = Object.keys(forecast().crossings) as CrossingKey[];
  await openCar(page);
  await page.unroute(api + '/v2/crossing-forecast');
  // Friday is like the five holiday days so far; Saturday has too few to say how much they differ.
  await page.route(api + '/v2/crossing-forecast', route => route.fulfill({ headers: cors, json: { ...forecast(), holidays: {
    20261106: { from: '20260907', dates: 5, crossings: Object.fromEntries(keys.map(key => [key, day([7, 22, 43])])) },
    20261107: { from: '20260912', dates: 2, crossings: Object.fromEntries(keys.map(key => [key, day([39, 39, 39])])) },
  } } }));
  await page.reload();
  await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: strings.en.journey.carMode, exact: true }).click();
  const panel = page.locator('section[aria-labelledby="car-ahead"]');
  await panel.getByRole('button', { name: 'Friday', exact: true }).click();
  await expect(minutes(page)).toContainText('22 min');
  await expect(minutes(page)).toContainText(carStrings.en.holidayBetween(7, 43));
  await expect(panel).toContainText(carStrings.en.holidayNote(5, 'Sep 7'));
  await expect(panel).toContainText(carStrings.en.holidayRange);
  await expect(panel).not.toContainText('Holidays and odd days are left out');
  await panel.getByRole('button', { name: 'Saturday', exact: true }).click();
  await expect(minutes(page)).toContainText('39 min');
  await expect(minutes(page)).not.toContainText('Could be');
  await expect(panel).toContainText(carStrings.en.aheadPlain);
  await panel.getByRole('button', { name: 'Monday', exact: true }).click();
  await expect(minutes(page)).toContainText('15 min');
  await expect(panel).toContainText(carStrings.en.aheadNote('Oct 7'));
});

test('from 11 PM the hours ahead start with tomorrow', async ({ page }) => {
  await openCar(page, { at: '2026-11-04T23:10' });
  await expect(page.locator('.car-days').first().getByRole('button')).toHaveText(['Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue']);
  await expect(page.getByRole('button', { name: 'Thursday', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(picked(page)).toHaveText('8:00 AM');
});

test('a tap or a slide along the graph reads that time, and the time stays for another day', async ({ page }) => {
  await openCar(page);
  await page.getByRole('button', { name: 'Thursday', exact: true }).click();
  const area = page.locator('.car-area'), dot = page.locator('.car-dot').first();
  await area.scrollIntoViewIfNeeded();
  const box = (await area.boundingBox())!;
  // The graph runs from 5 AM to 11:55 PM: 227 steps of 5 minutes.
  const at = (slots: number) => box.x + box.width * slots / 227;
  await page.touchscreen.tap(at(12), box.y + 40);
  await expect(picked(page)).toHaveText('6:00 AM');
  await page.mouse.move(at(12), box.y + 40);
  await page.mouse.down();
  await page.mouse.move(at(45), box.y + 60, { steps: 4 });
  await expect(picked(page)).toHaveText('8:45 AM');
  await page.mouse.move(box.x + box.width + 60, box.y + 60);
  await expect(picked(page)).toHaveText('11:55 PM');
  await page.mouse.move(at(18), box.y + 60);
  await page.mouse.up();
  await expect(picked(page)).toHaveText('6:30 AM');
  expect(Math.abs((await dot.boundingBox())!.x + 7 - at(18))).toBeLessThan(2);
  await page.getByRole('button', { name: 'Friday', exact: true }).click();
  await expect(picked(page)).toHaveText('6:30 AM');
});

test('a cut-off list of reports never says the way is clear', async ({ page }) => {
  await openCar(page);
  await expect(page.getByText(carStrings.en.clear.ToNY)).toBeVisible();
  const short = latest();
  Object.assign(short.sources.find(({ name }) => name === 'activeIncidents')!, { omitted: 3 });
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: short }));
  await page.locator('.car-refresh').click();
  await expect(page.getByText(carStrings.en.reportsCut)).toBeVisible();
  await expect(page.getByText(carStrings.en.clear.ToNY)).toHaveCount(0);
});

test('with only Port Authority messages missing, the way is not called clear', async ({ page }) => {
  await openCar(page);
  await expect(page.getByText(carStrings.en.clear.ToNY)).toBeVisible();
  const quiet = latest();
  Object.assign(quiet.sources.find(({ name }) => name === 'crossingAlerts')!, { receivedAt: now - 2 * 3_600_000 });
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: quiet }));
  await page.locator('.car-refresh').click();
  await expect(page.getByText(carStrings.en.reportsDown)).toBeVisible();
  await expect(page.getByText(carStrings.en.clear.ToNY)).toHaveCount(0);
});

test('a server without a forecast shows none, and one that fails says so and can be asked again', async ({ page }) => {
  await openCar(page, { guess: 404 });
  await expect(page.getByText(carStrings.en.door)).toBeVisible();
  await expect(page.getByText(carStrings.en.ahead.ToNY)).toHaveCount(0);
  await page.unroute(api + '/v2/crossing-forecast');
  await page.route(api + '/v2/crossing-forecast', route => route.fulfill({ status: 503, headers: cors, json: {} }));
  const modes = page.getByRole('navigation', { name: strings.en.journey.compare });
  await modes.getByRole('button', { name: 'Bus', exact: true }).click();
  await modes.getByRole('button', { name: 'Car', exact: true }).click();
  const failed = page.getByText(carStrings.en.aheadFailed), again = page.getByRole('button', { name: carStrings.en.retry });
  await expect(failed).toBeVisible();
  await page.unroute(api + '/v2/crossing-forecast');
  await page.route(api + '/v2/crossing-forecast', route => route.fulfill({ headers: cors, json: forecast() }));
  await again.click();
  await expect(picked(page)).toBeVisible();
  await expect(failed).toHaveCount(0);
});

test('the time asks again on a tap and keeps the last minutes when that fails', async ({ page }) => {
  await openCar(page);
  let release: (() => void) | undefined, status = 200;
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', async route => {
    await new Promise<void>(go => { release = go; });
    release = undefined;
    await route.fulfill({ status, headers: cors, json: latest(21) });
  });
  const refresh = page.locator('.car-refresh'), upper = page.locator('.car-level').first();
  await expect(refresh).toContainText('Port Authority, 7:48 AM');
  await refresh.click();
  await expect(refresh).toContainText('Checking…');
  await expect(upper).toContainText('50');
  await expect.poll(() => !!release).toBe(true);
  release!();
  await expect(upper).toContainText('21');
  status = 503;
  await refresh.click();
  await expect(refresh).toContainText('Checking…');
  await expect.poll(() => !!release).toBe(true);
  release!();
  await expect(refresh).toContainText('Check failed · Port Authority, 7:48 AM');
  await expect(upper).toContainText('21');
});

test('the bridge cameras are there when the times are not', async ({ page }) => {
  await openCar(page, { times: 503 });
  const s = carStrings.en, cameras = page.getByRole('link', { name: s.cameras });
  await expect(page.getByText(s.failed)).toBeVisible();
  await expect(cameras).toHaveCount(1);
  // The traffic still shows, with no pick: a closed level would not be known.
  const road = page.locator('.road-ahead');
  await expect(road.getByText(s.road.noClosures)).toBeVisible();
  await expect(road.locator('.road-photo svg g')).toHaveCount(2);
  await expect(road.locator('[data-pick="true"], .road-lanes, .road-verdict')).toHaveCount(0);
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await page.unroute(api + '/v1/latest');
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: cors, json: latest() }));
  await page.getByRole('button', { name: s.retry }).click();
  await expect(page.locator('.car-signs')).toBeVisible();
  await expect(cameras).toHaveCount(1);
});
