import AxeBuilder from '@axe-core/playwright';
import { devices, expect, test, type Page } from '@playwright/test';
import { chargeStrings as s } from '../../src/charge/chargeStrings';
import type { Charger, ChargerChange, ChargerQuery, SeenPrice } from '../../src/domain/chargers';
import { strings } from '../../src/ui/i18n';
import { charger, LIST_AT } from '../helpers/chargers';

const KEY = 'k'.repeat(43), NEW_KEY = 'n'.repeat(43), CODE = 'c'.repeat(43);
const api = 'https://dale-live.test.workers.dev', cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const here = { latitude: 40.9012, longitude: -74.0523 };
/** Made-up stations around a made-up spot, a fifth of a mile apart. */
const stations = (n: number): Charger[] => Array.from({ length: n }, (_, i) => charger(i + 1, { lat: here.latitude + (i + 1) * 0.003, lon: here.longitude, price: 0.3 + i / 100 }));
const named: Charger[] = [
  charger(1, { company: 'Sample Power', lat: 40.93, lon: -74.05, price: 0.6, low: 0.45, top: true, tags: ['Varies by time', '$0.99 session fee', 'Idle fee'], extras: ['By time of day: $0.45–$0.60/kWh', 'Plus $0.99 session fee', '$0.40/min idle fee after 10 min'] }),
  charger(2, { company: 'Example Charge', lat: 40.95, lon: -74.05, nacs: true, price: 0.52, times: [['00:00', '16:00', 0.31], ['16:00', '24:00', 0.52]], until: 4e12, tags: ['Varies by time'] }),
  charger(3, { company: 'Placeholder Electric Vehicle Network', lat: 40.91, lon: -74.05, price: null, seen: '' }),
];
test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 820 }, serviceWorkers: 'block' });

async function openCharge(page: Page, { rows = named as Charger[], status = 200, phone = true, theme = 'light', tap = true, roads = 200, as = 'member' as 'member' | 'guest' | 'ask', at = '/?printed=1&now=2026-12-28T07:00' } = {}) {
  const asked: ChargerQuery[] = [], routed: { origin: unknown }[] = [], reply = { status, roads, change: 200, keys: [KEY], gone: [] as string[], roadsAfter: undefined as Promise<void> | undefined };
  // The one shared list, as Dale Drive keeps it.
  const changes: ChargerChange[] = [], mine: Record<string, SeenPrice> = {}, off = new Set<string>();
  if (phone) { await page.context().grantPermissions(['geolocation']); await page.context().setGeolocation({ ...here, accuracy: 10 }); }
  await page.addInitScript(theme => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang: 'en', theme })), theme);
  await page.addInitScript(([as, key]) => { if (sessionStorage.getItem('who')) return; sessionStorage.setItem('who', '1'); if (as === 'member') localStorage.setItem('dale.charge.key.v1', key!); if (as === 'guest') localStorage.setItem('dale.charge.guest.v1', '1'); }, [as, KEY]);
  await page.route(api + '/**', route => route.fulfill({ status: 503, headers: cors, json: {} }));
  await page.route(api + '/v1/chargers', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers: cors });
    const { key, ...query } = route.request().postDataJSON() as ChargerQuery, signedIn = reply.keys.includes(key!);
    asked.push(query);
    return route.fulfill({ status: reply.status, headers: cors, json: { at: LIST_AT, signedIn, rows: rows.filter(({ id }) => !signedIn || !off.has(id)).map(row => signedIn && mine[row.id] ? { ...row, mine: mine[row.id] } : row), off: signedIn ? rows.filter(({ id }) => off.has(id)).map(row => ({ id: row.id, name: `${row.company}, ${row.street}, ${row.city}` })) : [] } });
  });
  await page.route(api + '/v1/chargers/change', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers: cors });
    const change = route.request().postDataJSON() as ChargerChange;
    changes.push(change);
    if (reply.change !== 200) return route.fulfill({ status: reply.change, headers: cors, json: {} });
    if (!reply.keys.includes(change.key)) return route.fulfill({ headers: cors, json: { ok: false, why: 'key' } });
    if (reply.gone.includes(change.id)) return route.fulfill({ headers: cors, json: { ok: false, why: 'gone' } });
    if ('off' in change) { if (change.off) off.add(change.id); else off.delete(change.id); return route.fulfill({ headers: cors, json: { ok: true } }); }
    if (change.price === null) { delete mine[change.id]; return route.fulfill({ headers: cors, json: { ok: true } }); }
    const { id, price, at = Date.parse('2026-12-28T17:00:00Z') } = change;
    mine[id] = { ...price, at };
    return route.fulfill({ headers: cors, json: { ok: true, mine: mine[id] } });
  });
  const signs: unknown[] = [];
  await page.route(api + '/v1/chargers/sign-*', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers: cors });
    const body = route.request().postDataJSON() as { code?: string };
    signs.push(body);
    if (body.code === undefined) return route.fulfill({ headers: cors, json: { ok: true } });
    if (body.code !== CODE) return route.fulfill({ headers: cors, json: { ok: false } });
    reply.keys.push(NEW_KEY);
    return route.fulfill({ headers: cors, json: { ok: true, key: NEW_KEY } });
  });
  // Google's sign-in, or rather Dale Drive's page behind it.
  const proofs: string[] = [];
  await page.route('https://drive.jeffchristman.com/dale?*', route => { proofs.push(new URL(route.request().url()).searchParams.get('proof')!); return route.fulfill({ contentType: 'text/html', body: '<h1>Pretend sign-in</h1>' }); });
  await page.route(api + '/v1/road-times', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers: cors });
    const { origin, stops } = route.request().postDataJSON() as { origin: unknown; stops: { id: string }[] };
    routed.push({ origin });
    await reply.roadsAfter;
    if (reply.roads !== 200) return route.fulfill({ status: reply.roads, headers: cors, json: {} });
    return route.fulfill({ headers: cors, json: { askedAt: LIST_AT, source: 'FOSSGIS OSRM', stops: stops.map(({ id }, i) => ({ id, driveMin: 9, driveMeters: 3000 + i * 100, driveMiles: 2, walkMin: null })) } });
  });
  // The road map on the phone: missing, so every drive comes from the made-up road service above.
  await page.route('**/data/roads*.dat*', route => route.fulfill({ status: 404 }));
  await page.goto(at);
  if (tap) await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click();
  return { asked, routed, reply, changes, mine, signs, proofs };
}
const openAgain = async (page: Page) => { await page.reload(); await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click(); };
const cards = (page: Page) => page.locator('.charge-list > li'), companies = (page: Page) => cards(page).locator('h2').allTextContents();

test('starts from the phone, cheapest right now first, with the drive on every card', async ({ page }) => {
  const { asked, routed } = await openCharge(page);
  await expect(cards(page)).toHaveCount(3);
  // The place leaves rounded to about a block, New York City left out.
  expect(asked).toEqual([{ lat: 40.901, lon: -74.052, miles: 10, leaveOutNyc: true, order: 'cheapest' }]);
  expect(routed).toEqual([{ origin: { lat: 40.901, lon: -74.052 } }]);
  expect(await companies(page)).toEqual(['Example Charge', 'Sample Power', 'Placeholder Electric Vehicle Network']);
  await expect(cards(page).first()).toContainText('$0.31/kWh now');
  await expect(cards(page).first().locator('.charge-note')).toHaveText('4 chargers / 150 kW max / Updated Dec 20');
  await expect(cards(page).nth(1)).toContainText('~$0.47–$0.62/kWh');
  await expect(cards(page).nth(1).locator('summary')).toContainText(/\d\.\d mi/);
  // The price, the miles and Details share one line, even with a price range.
  for (const card of await cards(page).all()) {
    const parts = await Promise.all(['strong', 'b', '.charge-open'].map(async part => (await card.locator('summary').locator(part).boundingBox())!));
    const middle = parts.map(({ y, height }) => y + height / 2);
    expect(Math.max(...middle) - Math.min(...middle)).toBeLessThan(6);
    expect(parts[0]!.x + parts[0]!.width).toBeLessThan(parts[1]!.x);
    expect(parts[1]!.x + parts[1]!.width).toBeLessThan(parts[2]!.x);
  }
  await expect(page.locator('.charge-ccs')).toHaveCount(2);
  await expect(page.locator('.charge-said')).toHaveCount(0); // nothing to say when all is well
  await expect(page.getByText('List updated 1:00 AM')).toBeVisible();
  // Each button goes to that one station.
  await expect(cards(page).first().getByRole('link', { name: s.sendTo('Example Charge, 2 Example Street') })).toHaveAttribute('href', 'https://drive.jeffchristman.com/my/chargers?id=made-up-2');
  await expect(cards(page).first().getByRole('link', { name: s.maps('2 Example Street, Sampleton') })).toHaveAttribute('href', /google\.com\/maps\/.*destination=40\.95,-74\.05$/);
  await expect(cards(page).first().getByRole('link')).toHaveCount(2); // the address and Send to Tesla, nothing else
  await cards(page).nth(1).locator('summary').click();
  await expect(cards(page).nth(1)).toContainText('$0.40/min idle fee after 10 min');
  await page.getByRole('button', { name: s.nearest }).click();
  await expect.poll(() => asked.length).toBe(2);
  await expect(page.locator('.charge-list[inert]')).toHaveCount(0);
  expect(routed).toHaveLength(1); // the same places are not measured twice
  await page.getByRole('button', { name: s.cheapest }).click();
  await expect(cards(page).first()).toContainText('Example Charge');
  expect(asked).toHaveLength(2);
});

test('an old price is marked on the card, and ChargePoint and Tesla cards link to the company’s own price page', async ({ page }) => {
  await openCharge(page, { rows: [
    charger(1, { company: 'ChargePoint', lat: 40.91, lon: -74.05, price: 0.3, tags: ['$0.99 session fee'], seen: '2026-05-13T12:00:00Z' }),
    charger(2, { company: 'Example Charge', lat: 40.93, lon: -74.05, price: 0.5 }),
    charger(3, { company: 'Tesla', lat: 40.870689, lon: -74.004883, price: 0.48 }),
  ] });
  const live = s.liveAt('ChargePoint');
  const old = cards(page).first(), recent = cards(page).filter({ hasText: 'Example Charge' });
  const date = old.getByText('Updated May 13, 2026');
  await expect(date).toBeVisible();
  // Red, with no box around it. A recent one is the color of the words beside it.
  const look = (card: typeof old) => card.locator('.charge-updated').evaluate(el => { const own = getComputedStyle(el), line = getComputedStyle(el.parentElement!); return [own.color === line.color, own.backgroundColor]; });
  expect([await look(old), await look(recent)]).toEqual([[false, 'rgba(0, 0, 0, 0)'], [true, 'rgba(0, 0, 0, 0)']]);
  await expect(old.getByRole('link', { name: live })).toBeHidden(); // under Details, so Send to Tesla stays the one button
  await old.locator('summary').click();
  await expect(old.getByRole('link', { name: live })).toHaveAttribute('href', 'https://driver.chargepoint.com/mapCenter/40.91/-74.05/18');
  // Small, wide enough to tap, and all three on one line. On the narrowest phones a wide font may push the last one down.
  const three = [old.getByRole('link', { name: live }), old.getByRole('button', { name: s.markOff }), old.getByRole('button', { name: s.editPrice })];
  for (const width of [390, 360, 320]) {
    await page.setViewportSize({ width, height: 820 });
    const pills = await Promise.all(three.map(async pill => (await pill.boundingBox())!));
    for (const { y, height, width: wide } of pills) { if (width > 320) expect(y).toBeCloseTo(pills[0]!.y, 0); expect(height).toBeLessThan(34); expect(wide).toBeGreaterThanOrEqual(44); }
  }
  await recent.locator('summary').click();
  await expect(recent.getByRole('link')).toHaveCount(2);
  const tesla = cards(page).filter({ has: page.getByRole('heading', { name: 'Tesla', exact: true }) }); // every card says Send to Tesla
  await tesla.locator('summary').click();
  await expect(tesla.getByRole('link', { name: s.liveAt('Tesla') })).toHaveAttribute('href', 'https://www.tesla.com/findus?bounds=40.8737,-74.0009,40.8677,-74.0089');
});

test('the gear keeps the distance and New York City, never the place', async ({ page }) => {
  const { asked } = await openCharge(page);
  await expect(cards(page)).toHaveCount(3);
  await page.locator('.charge-gear').click();
  await page.getByLabel(s.noNycLong).uncheck();
  await page.getByLabel(s.within).selectOption('25');
  await expect.poll(() => asked.at(-1)).toMatchObject({ miles: 25, leaveOutNyc: false });
  await page.locator('.charge-gear').click();
  await expect(page.locator('.charge-bar')).not.toContainText(/miles|NYC|New York/, { useInnerText: true }); // only in the settings
  const saved = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(saved).toContain('25');
  expect(saved).not.toMatch(/40\.90|74\.05/);
  await page.reload();
  await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click();
  await page.locator('.charge-gear').click();
  await expect(page.getByLabel(s.within)).toHaveValue('25');
  await expect(page.getByLabel(s.noNycLong)).not.toBeChecked();
});

test('shows road miles or none, never a straight line, and measures again on a tap', async ({ page }) => {
  const { reply } = await openCharge(page, { roads: 503 });
  await expect(page.getByText(s.someMissing)).toBeVisible();
  await expect(cards(page)).toHaveCount(3);
  await expect(page.locator('.charge-list')).not.toContainText(/straight|\d mi\b/);
  await expect(cards(page).first()).toContainText(s.noMiles);
  reply.roads = 200;
  await page.getByRole('button', { name: s.retry }).click();
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  await expect(page.getByText(s.someMissing)).toHaveCount(0);
});

test('shows the list while the drives are still being measured, and the miles fill in (Jeff, Dec 30, 2026: "I have to wait and wait")', async ({ page }) => {
  const { reply } = await openCharge(page, { tap: false });
  let arrive = () => {};
  reply.roadsAfter = new Promise(resolve => { arrive = resolve; });
  await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click();
  await expect(cards(page)).toHaveCount(3, { timeout: 4000 });
  const before = await companies(page);
  await expect(cards(page).first()).toContainText(s.soon);
  await expect(page.locator('.charge-list')).not.toContainText(/\d mi\b/);
  await expect(page.locator('.charge-list[inert]')).toHaveCount(0); // ready to use already
  await expect(page.getByText(s.someMissing)).toHaveCount(0); // nothing has failed
  await cards(page).nth(2).locator('summary').click();
  await cards(page).nth(2).getByRole('button', { name: s.markOff }).click();
  await expect(cards(page).nth(2)).toContainText('is off the list for everyone.');
  await cards(page).nth(1).locator('summary').click();
  arrive();
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  await expect(cards(page).nth(2)).toContainText('is off the list for everyone.'); // and so is its Put back
  expect(await companies(page)).toEqual(before.slice(0, 2)); // nothing moved under the thumb
  await expect(cards(page).nth(1).locator('details')).toHaveAttribute('open', '');
});

test('starts from Hackensack when the phone won’t say, and moves when it does', async ({ page }) => {
  // The phone may repeat a place it read up to ten seconds ago; here every look is a new one.
  await page.addInitScript(() => { const watch = navigator.geolocation.watchPosition.bind(navigator.geolocation); navigator.geolocation.watchPosition = (ok, bad, options) => watch(ok, bad, { ...options, maximumAge: 0 }); });
  const { asked } = await openCharge(page, { phone: false });
  await expect(page.getByText(`${s.off} ${s.fromHackensack}`)).toBeVisible();
  await expect(cards(page).first()).toBeVisible();
  expect(asked[0]).toMatchObject({ lat: 40.887, lon: -74.041 });
  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation(here);
  await page.getByRole('button', { name: s.here }).click(); // right in the message
  await expect.poll(() => asked.at(-1)).toMatchObject({ lat: 40.901, lon: -74.052 });
  await expect(page.getByText(s.off)).toHaveCount(0);
  await expect(page.locator('.charge-list[inert]')).toHaveCount(0);
  await page.context().setGeolocation({ latitude: 40.95, longitude: -74.1 });
  await page.locator('.charge-gear').click();
  await page.getByRole('button', { name: s.here }).click(); // and again after he has moved
  await expect.poll(() => asked.at(-1)).toMatchObject({ lat: 40.95, lon: -74.1 });
});

test('a rough first fix shows a list at once, and the exact one after it moves the list with no tap (Jeff, Jan 1, 2027: "We need to use precise location")', async ({ page }) => {
  await page.addInitScript(() => { const watch = navigator.geolocation.watchPosition.bind(navigator.geolocation); navigator.geolocation.watchPosition = (ok, bad, options) => watch(ok, bad, { ...options, maximumAge: 0 }); });
  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation({ latitude: 40.9031, longitude: -74.0541, accuracy: 150 }); // cell towers: a few blocks off
  const { asked, routed } = await openCharge(page, { phone: false });
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  expect(asked.at(-1)).toMatchObject({ lat: 40.903, lon: -74.054 });
  await page.context().setGeolocation({ ...here, accuracy: 8 }); // and then the satellites
  await expect.poll(() => asked.at(-1)).toMatchObject({ lat: 40.901, lon: -74.052 });
  await expect.poll(() => routed.at(-1)).toEqual({ origin: { lat: 40.901, lon: -74.052 } }); // the block: the exact place never leaves the phone
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  // The phone is sure, so the watch has stopped, which spares the battery: nothing moves the list until the next look.
  const sofar = asked.length;
  await page.context().setGeolocation({ latitude: 40.95, longitude: -74.1, accuracy: 8 });
  await page.waitForTimeout(600);
  expect(asked).toHaveLength(sofar);
});

test('the miles follow a car on its way: the phone is asked again every minute while the tab shows, and a phone that hasn’t moved changes nothing', async ({ page }) => {
  await page.clock.install();
  // Every look is a new one, and `gpsDown` is a garage: the phone can't say where it is.
  await page.addInitScript(() => {
    const watch = navigator.geolocation.watchPosition.bind(navigator.geolocation);
    navigator.geolocation.watchPosition = (ok, bad, options) => {
      if (!(window as unknown as { gpsDown?: boolean }).gpsDown) return watch(ok, bad, { ...options, maximumAge: 0 });
      queueMicrotask(() => bad?.({ code: 2, message: '', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }));
      return 0;
    };
  });
  const { asked, routed } = await openCharge(page);
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  const sofar = asked.length, measured = routed.length;
  await page.clock.fastForward(61_000); // parked: the same place, so no new list and nothing measured again
  await page.waitForTimeout(600);
  expect([asked.length, routed.length]).toEqual([sofar, measured]);
  await page.context().setGeolocation({ latitude: 40.95, longitude: -74.1, accuracy: 8 }); // and a few miles up the road
  await page.clock.fastForward(61_000);
  await expect.poll(() => asked.at(-1)).toMatchObject({ lat: 40.95, lon: -74.1 });
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  // In a garage the look nobody asked for gives up without a word, and the list stays.
  await page.evaluate(() => { (window as unknown as { gpsDown?: boolean }).gpsDown = true; });
  await page.clock.fastForward(61_000);
  await page.waitForTimeout(600);
  await expect(page.getByText(s.missed)).toHaveCount(0);
  await expect(cards(page).first()).toContainText(/\d\.\d mi/);
  // A tap is a look he asked for, and that one says so.
  await page.locator('.charge-gear').click();
  await page.getByRole('button', { name: s.here }).click();
  await expect(page.getByText(`${s.missed} ${s.last}`)).toBeVisible();
});

test('says when the list didn’t load, was asked too often or is empty, and tries again', async ({ page }) => {
  const { reply } = await openCharge(page, { status: 503, rows: [] });
  await expect(page.getByText(s.failed)).toBeVisible();
  reply.status = 429;
  await page.getByRole('button', { name: s.retry }).click();
  await expect(page.getByText(s.busy)).toBeVisible();
  reply.status = 200;
  await page.getByRole('button', { name: s.retry }).click();
  await expect(page.getByText('No fast chargers within 10 miles outside New York City. Try a longer distance.', { exact: true })).toBeVisible();
  // The longest distance there is never offers a longer one, and New York City's being hidden is said.
  await page.locator('.charge-gear').click();
  await page.getByLabel(s.within).selectOption('25');
  await expect(page.getByText('No fast chargers within 25 miles outside New York City.', { exact: true })).toBeVisible();
  await page.getByLabel(s.noNycLong).uncheck();
  await expect(page.getByText('No fast chargers within 25 miles.', { exact: true })).toBeVisible();
});

test('takes a price you saw, with several by hour and its fees, into the shared list, and lets anyone signed in change or remove it', async ({ page }) => {
  const { changes } = await openCharge(page);
  const card = cards(page).filter({ hasText: 'Placeholder Electric Vehicle Network' }), box = (name: string) => card.getByLabel(name, { exact: true }), button = (name: string) => card.getByRole('button', { name, exact: true });
  const field = box('Electricity price'), units = (of: string) => card.getByRole('radiogroup', { name: s.chargedPer(of), exact: true });
  await expect(card).toContainText('Price not listed');
  await card.locator('summary').click();
  await card.getByRole('button', { name: s.editPrice }).click();
  await expect(field).toBeFocused();
  await button('Save').click();
  await expect(card).toContainText(s.needsPower);
  await field.fill('45');
  await button('Save').click();
  await expect(card).toContainText(s.typeLike);
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await field.fill('0.20');
  // A second price for the rest of the day starts where the first one ends.
  await box('Electricity from').fill('06:00');
  await box('Electricity to').fill('20:00');
  await card.getByRole('button', { name: `${s.addHours}: Electricity` }).click();
  await expect(box('Electricity 2 price')).toBeFocused();
  await expect(box('Electricity 2 from')).toHaveValue('20:00');
  await box('Electricity 2 price').fill('6');
  await units('Electricity 2').getByRole('radio', { name: 'hour' }).check();
  await expect(units('Electricity').getByRole('radio', { name: 'kWh' })).toBeChecked(); // each has its own
  await button('Save').click();
  await expect(card).toContainText(s.bothTimes);
  await expect(box('Electricity 2 to')).toBeFocused();
  await box('Electricity 2 to').fill('07:00');
  await button('Save').click();
  await expect(card).toContainText(s.overlaps);
  await box('Electricity 2 to').fill('06:00');
  await box(`${s.connection} ${s.flatFee}`).fill('0.99');
  await box('Session fee price').fill('0.02');
  expect((await new AxeBuilder({ page }).include('.charge-list').analyze()).violations).toEqual([]);
  await button('Save').click();
  await expect(card).toContainText(s.saved);
  await expect(card.locator('summary')).toContainText('~$0.24/kWh');
  await expect(card.locator('summary')).toContainText('Updated Dec 28 (manual)');
  await expect(card.locator('.charge-lines')).toHaveText('Electricity$0.20/kWh, 6 AM to 8 PM; $6.00/hour, 8 PM to 6 AMConnection fee$0.99Session fee$0.02/min');
  const saved = { power: [{ rate: 0.2, unit: 'kWh', hours: ['06:00', '20:00'] }, { rate: 6, unit: 'hour', hours: ['20:00', '06:00'] }], session: [{ rate: 0.02, unit: 'min' }], connect: 0.99 };
  expect(changes).toEqual([{ key: KEY, id: 'made-up-3', price: saved }]);
  expect((await companies(page)).at(-1)).toBe('Placeholder Electric Vehicle Network'); // it stays put, still open
  await expect(card.getByRole('button', { name: s.editPrice })).toBeFocused();
  // The next list puts it where it belongs, for everyone signed in.
  await openAgain(page);
  await expect(cards(page).first()).toContainText('Placeholder Electric Vehicle Network');
  await card.locator('summary').click();
  await card.getByRole('button', { name: s.editPrice }).click();
  await expect(field).toHaveValue('0.20');
  await expect(box('Electricity 2 price')).toHaveValue('6.00');
  await expect(units('Electricity 2').getByRole('radio', { name: 'hour' })).toBeChecked();
  await card.getByRole('button', { name: s.less('Electricity'), exact: true }).click();
  await expect(field).toHaveValue('6.00'); // the second moved up, whole
  await expect(box('Electricity from')).toHaveValue('20:00');
  await expect(card.getByRole('button', { name: `${s.addHours}: Electricity` })).toBeFocused();
  await button('Remove').click();
  await expect(card.locator('summary')).toContainText('Price not listed');
  await expect(card).toContainText(s.removed);
});

test('a price that doesn’t save says so and keeps what was typed', async ({ page }) => {
  const { reply } = await openCharge(page);
  const card = cards(page).first(), field = card.getByLabel('Electricity price', { exact: true }), save = card.getByRole('button', { name: s.save, exact: true });
  await card.locator('summary').click();
  await card.getByRole('button', { name: s.editPrice }).click();
  await field.fill('0.23');
  for (const [status, words] of [[503, s.failedSave], [429, s.busySave]] as const) {
    reply.change = status;
    await save.click();
    await expect(card).toContainText(words);
    await expect(field).toHaveValue('0.23');
  }
  await expect(card.locator('summary')).toContainText('$0.31/kWh now');
});

test('takes a place that isn’t available off the list for everyone, and puts it back', async ({ page }) => {
  await openCharge(page);
  const name = 'Placeholder Electric Vehicle Network', card = cards(page).filter({ hasText: name });
  const mark = async () => { await card.locator('summary').click(); await card.getByRole('button', { name: s.markOff }).click(); };
  await mark();
  // A slip of the thumb is one tap to undo, right where the card was.
  await expect(card).toContainText('is off the list for everyone.');
  await expect(card.getByRole('button', { name: s.putBack })).toBeFocused();
  expect((await new AxeBuilder({ page }).include('.charge-list').analyze()).violations).toEqual([]);
  await card.getByRole('button', { name: s.putBack }).click();
  await expect(card.locator('summary')).toContainText('Price not listed');
  await mark();
  await expect(card).toContainText('is off the list for everyone.');
  await openAgain(page);
  await expect(cards(page)).toHaveCount(named.length - 1);
  await expect(card).toHaveCount(0);
  await page.locator('.charge-gear').click();
  await expect(page.locator('.charge-offs')).toContainText(name);
  expect((await new AxeBuilder({ page }).include('.charge-bar').analyze()).violations).toEqual([]);
  await page.locator('.charge-offs').getByRole('button', { name: s.putBack }).click();
  await expect(card).toHaveCount(1);
  await expect(page.locator('.charge-offs')).toHaveCount(0);
});

/** What a phone kept to itself before there was one list, put there once. */
const seed = (page: Page, prices: object, off: object) => page.addInitScript(([prices, off]) => { if (localStorage.getItem('seeded')) return; localStorage.setItem('seeded', '1'); localStorage.setItem('dale.charge.seen.v1', prices!); localStorage.setItem('dale.charge.off.v1', off!); }, [JSON.stringify(prices), JSON.stringify(off)]);

test('offers what this phone kept to itself before to the shared list, and lets go only of what the list took', async ({ page }) => {
  const at = Date.parse('2026-12-27T15:00:00Z');
  await seed(page, { 'made-up-3': { price: 0.2, per: 'kWh', at }, 'made-up-9': { price: 0.3, per: 'kWh', at } }, { 'made-up-1': 'Sample Power' });
  const { changes, reply } = await openCharge(page);
  reply.gone.push('made-up-9'); // not in the list today
  await expect(page.getByText(s.leftover(3))).toBeVisible();
  await expect(cards(page)).toHaveCount(3); // one list: nothing of its own shows
  await page.getByRole('button', { name: s.share }).click();
  await expect(cards(page)).toHaveCount(2);
  await expect(cards(page).first()).toContainText('$0.20/kWh');
  await expect(page.getByText(`${s.leftover(1)} ${s.gone}`)).toBeVisible();
  const kwh = (rate: number) => ({ price: { power: [{ rate, unit: 'kWh' }] }, at });
  expect(changes).toEqual([{ key: KEY, id: 'made-up-3', ...kwh(0.2) }, { key: KEY, id: 'made-up-9', ...kwh(0.3) }, { key: KEY, id: 'made-up-1', off: true }]);
  // Back in the list another day, it is taken too.
  reply.gone = [];
  await openAgain(page);
  await expect(page.getByText(s.leftover(1))).toBeVisible();
  await page.getByRole('button', { name: s.share }).click();
  await expect(page.getByRole('button', { name: s.share })).toHaveCount(0);
});

test('a mark on a place the list no longer has goes away quietly, and a price it refuses can be removed', async ({ page }) => {
  const at = Date.parse('2026-12-27T15:00:00Z'), remove = page.getByRole('button', { name: s.removeRefused });
  await seed(page, { 'made-up-3': { price: 0.2, per: 'kWh', at }, 'made-up-9': { price: 0.3, per: 'kWh', at } }, { 'made-up-8': 'Sample Power' });
  const { reply } = await openCharge(page);
  reply.gone.push('made-up-8', 'made-up-9');
  await expect(page.getByText(s.leftover(3))).toBeVisible();
  await expect(remove).toHaveCount(0); // nothing to remove until the list has said no
  await page.getByRole('button', { name: s.share }).click();
  await expect(page.getByText(`${s.leftover(1)} ${s.gone}`)).toBeVisible();
  await remove.click();
  await expect(page.getByRole('button', { name: s.share })).toHaveCount(0);
  await openAgain(page);
  await expect(cards(page).first()).toBeVisible();
  await expect(page.getByRole('button', { name: s.share })).toHaveCount(0);
});

test('a mark alone on a place the list no longer has leaves nothing behind', async ({ page }) => {
  await seed(page, {}, { 'made-up-8': 'Sample Power' });
  const { reply } = await openCharge(page);
  reply.gone.push('made-up-8');
  await page.getByRole('button', { name: s.share }).click();
  await expect(page.getByRole('button', { name: s.share })).toHaveCount(0);
  await expect(page.getByText(s.gone)).toHaveCount(0);
});

test('sharing stops when it is too much at once, and keeps the rest for later', async ({ page }) => {
  const at = Date.parse('2026-12-27T15:00:00Z');
  await seed(page, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`made-up-${i + 1}`, { price: 0.2, per: 'kWh', at }])), {});
  const { changes, reply } = await openCharge(page, { rows: stations(12) });
  await page.route(api + '/v1/chargers/change', route => { if (changes.length === 10) reply.change = 429; return route.fallback(); });
  await page.getByRole('button', { name: s.share }).click();
  await expect(page.getByText(`${s.leftover(2)} ${s.busySave}`)).toBeVisible();
  expect(changes).toHaveLength(11); // the last one was refused, and nothing more was sent
  reply.change = 200; changes.length = 0;
  await openAgain(page);
  await page.getByRole('button', { name: s.share }).click();
  await expect(page.getByRole('button', { name: s.share })).toHaveCount(0);
  expect(changes.map(({ id }) => id)).toEqual(['made-up-11', 'made-up-12']);
});

test('a ChargePoint account halves its fee on every card, on this phone', async ({ page }) => {
  await openCharge(page, { rows: [charger(1, { company: 'ChargePoint', lat: 40.91, lon: -74.05, price: 0.3, tags: ['$0.99 session fee'] })] });
  const card = cards(page).first();
  await card.locator('summary').click();
  await expect(card.locator('.charge-lines')).toContainText('Connection fee$0.99');
  await page.locator('.charge-gear').click();
  await page.getByLabel(s.account).check();
  await expect(card.locator('.charge-lines')).toContainText('Connection fee$0.49');
  await openAgain(page);
  await card.locator('summary').click();
  await expect(card.locator('.charge-lines')).toContainText('Connection fee$0.49');
  await card.getByRole('button', { name: s.editPrice }).click();
  await expect(card.getByLabel(`${s.connection} ${s.withAccount}`)).toHaveAttribute('placeholder', '0.49');
});

test('asks first: sign in with Google, or go on as a guest, who sees public prices only', async ({ page }) => {
  const { asked, mine, reply } = await openCharge(page, { as: 'ask' });
  mine['made-up-3'] = { power: [{ rate: 0.11, unit: 'kWh' }], at: LIST_AT };
  await expect(page.getByText(s.signInWhy)).toBeVisible();
  expect((await new AxeBuilder({ page }).include('.charge-tab').analyze()).violations).toEqual([]);
  expect(asked).toEqual([]); // nothing is asked, nor the phone's place, until there is an answer
  await page.getByRole('button', { name: s.guest }).click();
  await expect(cards(page)).toHaveCount(3);
  await expect(page.locator('.charge-list')).not.toContainText('$0.11');
  await cards(page).first().locator('summary').click();
  await expect(page.getByRole('button', { name: s.editPrice })).toHaveCount(0);
  await expect(page.getByRole('button', { name: s.markOff })).toHaveCount(0);
  // Remembered, and changed under the gear.
  await openAgain(page);
  await expect(cards(page)).toHaveCount(3);
  await page.locator('.charge-gear').click();
  await page.getByRole('button', { name: s.signIn }).click();
  await expect(page.getByText(s.signInWhy)).toBeVisible();
  // Not a guest any more, so a sign-in that goes nowhere doesn't quietly end as one.
  await openAgain(page);
  await expect(page.getByText(s.signInWhy)).toBeVisible();
  expect(reply.keys).toEqual([KEY]);
});

test('signs in through Google and back, shows the shared prices, and signs out', async ({ page }) => {
  const { mine, proofs, signs } = await openCharge(page, { as: 'ask' });
  mine['made-up-3'] = { power: [{ rate: 0.11, unit: 'kWh' }], at: LIST_AT };
  await page.getByRole('button', { name: s.signIn }).click();
  await expect(page.getByText('Pretend sign-in')).toBeVisible();
  expect(proofs).toHaveLength(1);
  // The way back is Dale's front page, with the code after the #.
  await page.goto(`/?printed=1&now=2026-12-28T07:00#charge-code=${CODE}`);
  await expect(cards(page).first()).toContainText('$0.11/kWh');
  expect(page.url()).not.toContain('charge-code');
  const { secret } = signs[0] as { secret: string };
  expect(signs).toEqual([{ code: CODE, secret }]);
  expect(await page.evaluate(async secret => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''), secret)).toBe(proofs[0]);
  // Back leads home, and coming to Charge again asks nothing.
  await page.goBack();
  await expect(page.locator('.charge-tab')).toHaveCount(0);
  expect(page.url()).not.toContain('charge-code');
  await openAgain(page);
  await expect(cards(page).first()).toContainText('$0.11/kWh');
  await page.locator('.charge-gear').click();
  await page.getByRole('button', { name: s.signOut }).click();
  await expect(page.getByText(s.signInWhy)).toBeVisible();
  await expect.poll(() => signs.at(-1)).toEqual({ key: NEW_KEY });
  await openAgain(page);
  await expect(page.getByText(s.signInWhy)).toBeVisible();
});

test('says so when a sign-in didn’t go through, or has ended', async ({ page }) => {
  await openCharge(page, { as: 'ask', tap: false, at: `/?printed=1&now=2026-12-28T07:00#charge-code=${'x'.repeat(43)}` });
  await expect(page.getByText(s.signInFailed)).toBeVisible(); // this phone never asked for that code
  await expect(page.getByRole('button', { name: s.signIn })).toBeEnabled();
});

test('back from Google, a guest never sees the guest list first', async ({ page }) => {
  await page.addInitScript(() => new MutationObserver(() => { if (document.querySelector('.charge-bar')) document.documentElement.dataset.list = 'shown'; }).observe(document, { subtree: true, childList: true }));
  await openCharge(page, { as: 'guest', tap: false, at: `/?printed=1&now=2026-12-28T07:00#charge-code=${'x'.repeat(43)}` });
  await expect(page.getByText(s.signInFailed)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.list)).toBeUndefined();
});

test('a slow save never covers a newer price from another phone', async ({ page }) => {
  const { asked, mine } = await openCharge(page), at = LIST_AT;
  let answer = () => {};
  await page.route(api + '/v1/chargers/change', route => {
    if (route.request().method() === 'OPTIONS') return route.fallback();
    const ours = { power: [{ rate: 0.33, unit: 'kWh' as const }], at };
    mine['made-up-3'] = ours; // saved there, and the word of it takes its time
    answer = () => void route.fulfill({ headers: cors, json: { ok: true, mine: ours } });
  });
  const card = cards(page).filter({ hasText: 'Placeholder' });
  await card.locator('summary').click();
  await card.getByRole('button', { name: s.editPrice }).click();
  await card.getByRole('textbox').first().fill('0.33');
  await card.getByRole('button', { name: s.save, exact: true }).click();
  await expect.poll(() => mine['made-up-3']?.power[0]!.rate).toBe(0.33);
  mine['made-up-3'] = { power: [{ rate: 0.44, unit: 'kWh' }], at }; // another phone, a moment later
  await page.getByRole('button', { name: s.nearest }).click();
  await expect(card).toContainText('$0.44/kWh');
  const before = asked.length;
  answer();
  await expect.poll(() => asked.length).toBe(before + 1);
  await expect(card).toContainText('$0.44/kWh');
  await expect(card).not.toContainText('$0.33');
});

test('nothing typed or tapped while an answer is on its way is lost or undoes something newer', async ({ page }) => {
  const { changes } = await openCharge(page);
  let answer = () => {}, held = new Promise<void>(go => { answer = go; });
  await page.route(api + '/v1/chargers/change', async route => { await held; await route.fallback(); });
  const card = cards(page).filter({ hasText: 'Placeholder' });
  await card.locator('summary').click();
  await card.getByRole('button', { name: s.editPrice }).click();
  const box = card.getByRole('textbox').first();
  await box.fill('0.33');
  await card.getByRole('button', { name: s.save, exact: true }).click();
  await expect(card.getByText(s.saving)).toBeVisible();
  await box.pressSequentially('9');
  await expect(box).toHaveValue('0.33'); // it closes on what was sent, so it says nothing else meanwhile
  answer();
  await expect(card).toContainText('$0.33/kWh');
  // Two taps on Put back count once.
  await card.getByRole('button', { name: s.markOff }).click();
  const back = page.getByRole('button', { name: s.putBack }).first();
  await expect(back).toBeFocused();
  held = new Promise(go => { answer = go; });
  await back.click();
  await back.click();
  answer();
  await expect(card.locator('summary')).toBeVisible();
  expect(changes.slice(1).map(change => 'off' in change && change.off)).toEqual([true, false]);
});

test('a tap on Remove these hours during a save that fails never moves the keyboard later', async ({ page }) => {
  const { reply } = await openCharge(page);
  let answer = () => {};
  const held = new Promise<void>(go => { answer = go; });
  await page.route(api + '/v1/chargers/change', async route => { await held; await route.fallback(); });
  reply.change = 503;
  const card = cards(page).filter({ hasText: 'Placeholder' }), box = card.getByRole('textbox').first();
  await card.locator('summary').click();
  await card.getByRole('button', { name: s.editPrice }).click();
  await box.fill('0.33');
  await card.getByLabel(`${s.electricity} ${s.from}`, { exact: true }).fill('08:00');
  await card.getByLabel(`${s.electricity} ${s.to}`, { exact: true }).fill('12:00');
  await card.getByRole('button', { name: s.addHours }).first().click();
  await card.getByLabel(s.price(`${s.electricity} 2`), { exact: true }).fill('0.44');
  await card.getByLabel(`${s.electricity} 2 ${s.to}`, { exact: true }).fill('20:00');
  await card.getByRole('button', { name: s.save, exact: true }).click();
  await card.getByRole('button', { name: s.less(`${s.electricity} 2`) }).click();
  answer();
  await expect(card.getByText(s.failedSave)).toBeVisible();
  await expect(box).toHaveValue('0.33');
  await box.fill('0.34');
  await expect(box).toHaveValue('0.34');
  await expect(box).toBeFocused();
});

test('leaving Charge while signing in still ends signed in', async ({ page }) => {
  let answer = () => {};
  const held = new Promise<void>(go => { answer = go; }), { signs } = await openCharge(page, { as: 'ask' });
  await page.getByRole('button', { name: s.signIn }).click();
  await expect(page.getByText('Pretend sign-in')).toBeVisible();
  await page.route(api + '/v1/chargers/sign-*', async route => { await held; await route.fallback(); });
  await page.goto(`/?printed=1&now=2026-12-28T07:00#charge-code=${CODE}`);
  await expect(page.getByText(s.signingIn)).toBeVisible();
  const tabs = page.getByRole('navigation', { name: strings.en.journey.compare });
  await tabs.getByRole('button', { name: 'Train', exact: true }).click();
  await expect(page.locator('.charge-tab')).toHaveCount(0);
  await tabs.getByRole('button', { name: 'Charge', exact: true }).click();
  await expect(page.getByText(s.signingIn)).toBeVisible();
  answer();
  await expect(cards(page)).toHaveCount(3);
  await page.locator('.charge-gear').click();
  await expect(page.getByRole('button', { name: s.signOut })).toBeVisible();
  expect(signs).toHaveLength(1);
});

test('a key that no longer works is let go of, with a way to sign in again', async ({ page }) => {
  const { reply } = await openCharge(page);
  await expect(cards(page)).toHaveCount(3);
  reply.keys = []; // signed out everywhere
  await cards(page).first().locator('summary').click();
  await cards(page).first().getByRole('button', { name: s.markOff }).click();
  await expect(page.getByText(s.signInEnded)).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(KEY);
});

test('a list asked for with an old key goes back to the question', async ({ page }) => {
  const { reply, routed } = await openCharge(page, { tap: false });
  reply.keys = [];
  await openAgain(page);
  await expect(page.getByText(s.signInEnded)).toBeVisible();
  expect(routed).toEqual([]); // and no drives are worked out for a list nobody will see
});

test('shows twenty at a time', async ({ page }) => {
  await openCharge(page, { rows: stations(30) });
  await expect(cards(page)).toHaveCount(20);
  await page.getByRole('button', { name: s.more }).click();
  await expect(cards(page)).toHaveCount(30);
});

test('a Charge tab that can’t load leaves Bus, Train and Car working', async ({ page }) => {
  await page.route('**/assets/ChargeTab-*.js', route => route.abort());
  await openCharge(page);
  await expect(page.getByText(strings.en.loadingSectionFailed)).toBeVisible();
  for (const mode of [strings.en.journey.carMode, strings.en.journey.trainMode, strings.en.journey.busMode]) {
    const button = page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: mode, exact: true });
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText(strings.en.loadingSectionFailed)).toHaveCount(0);
  }
});

for (const theme of ['light', 'dark']) test(`fits a narrow phone and enlarged text, and passes axe (${theme})`, async ({ page }) => {
  await openCharge(page, { theme, rows: [...named, charger(4, { company: 'ChargePoint', lat: 40.92, lon: -74.05, price: 0.3, seen: '2026-05-13T12:00:00Z' })] });
  await expect(cards(page)).toHaveCount(4);
  await cards(page).first().locator('summary').click(); // an old price, with its link open
  const point = cards(page).filter({ hasText: 'ChargePoint' }).first(); // the longest form there is
  if (!await point.locator('details').evaluate(d => (d as HTMLDetailsElement).open)) await point.locator('summary').click();
  await point.getByRole('button', { name: s.editPrice }).click();
  await point.getByRole('button', { name: `${s.addHours}: Electricity` }).click();
  for (const box of await point.locator('input[type=time]').all()) await box.fill('20:00');
  await page.locator('.charge-gear').click();
  const { violations } = await new AxeBuilder({ page }).include('.charge-tab').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(' | ')}`)).toEqual([]);
  for (const [width, size] of [[320, '100%'], [320, '200%'], [390, '200%']] as const) {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, size);
    expect(await page.locator('.charge-tab').evaluate(tab => [...tab.querySelectorAll('*')].filter(el => !el.closest('.sr-only') && el.getBoundingClientRect().right > innerWidth + 1).map(el => el.className || el.tagName)), `${width} ${size}`).toEqual([]);
    for (const button of await page.locator('.charge-tab').locator('button:not(.charge-pill):visible, a.charge-send:visible, a.charge-address:visible, summary:visible').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    // The pills are small to look at. The room around them that takes a tap too makes up the rest.
    for (const pill of await page.locator('.charge-pill:visible').all()) expect(await pill.evaluate(el => el.getBoundingClientRect().height - 2 * parseFloat(getComputedStyle(el, '::after').top))).toBeGreaterThanOrEqual(43.5);
  }
});
