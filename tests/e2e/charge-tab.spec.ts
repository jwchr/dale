import AxeBuilder from '@axe-core/playwright';
import { devices, expect, test, type Page } from '@playwright/test';
import { chargeStrings as s } from '../../src/charge/chargeStrings';
import type { Charger, ChargerQuery } from '../../src/domain/chargers';
import { strings } from '../../src/ui/i18n';
import { charger, LIST_AT } from '../helpers/chargers';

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

async function openCharge(page: Page, { rows = named as Charger[], status = 200, phone = true, theme = 'light', tap = true, roads = 200 } = {}) {
  const asked: ChargerQuery[] = [], routed: { origin: unknown }[] = [], reply = { status, roads };
  if (phone) { await page.context().grantPermissions(['geolocation']); await page.context().setGeolocation({ ...here, accuracy: 10 }); }
  await page.addInitScript(theme => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang: 'en', theme })), theme);
  await page.route(api + '/**', route => route.fulfill({ status: 503, headers: cors, json: {} }));
  await page.route(api + '/v1/chargers', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers: cors });
    asked.push(route.request().postDataJSON() as ChargerQuery);
    return route.fulfill({ status: reply.status, headers: cors, json: { at: LIST_AT, rows } });
  });
  await page.route(api + '/v1/road-times', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers: cors });
    const { origin, stops } = route.request().postDataJSON() as { origin: unknown; stops: { id: string }[] };
    routed.push({ origin });
    if (reply.roads !== 200) return route.fulfill({ status: reply.roads, headers: cors, json: {} });
    return route.fulfill({ headers: cors, json: { askedAt: LIST_AT, source: 'FOSSGIS OSRM', stops: stops.map(({ id }, i) => ({ id, driveMin: 9, driveMeters: 3000 + i * 100, driveMiles: 2, walkMin: null })) } });
  });
  // The road map on the phone: missing, so every drive comes from the made-up road service above.
  await page.route('**/data/roads.dat*', route => route.fulfill({ status: 404 }));
  await page.goto('/?printed=1&now=2026-12-28T07:00');
  if (tap) await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click();
  return { asked, routed, reply };
}
const cards = (page: Page) => page.locator('.charge-list > li'), companies = (page: Page) => cards(page).locator('h2').allTextContents();

test('starts from the phone, cheapest right now first, with the drive on every card', async ({ page }) => {
  const { asked, routed } = await openCharge(page);
  await expect(cards(page)).toHaveCount(3);
  // The place leaves rounded to about a block, New York City left out.
  expect(asked).toEqual([{ lat: 40.901, lon: -74.052, miles: 10, leaveOutNyc: true, order: 'cheapest' }]);
  expect(routed).toEqual([{ origin: { lat: 40.901, lon: -74.052 } }]);
  expect(await companies(page)).toEqual(['Example Charge', 'Sample Power', 'Placeholder Electric Vehicle Network']);
  await expect(cards(page).first()).toContainText('$0.31/kWh now');
  await expect(cards(page).first()).toContainText('$0.52 from 4 PM');
  await expect(cards(page).nth(1)).toContainText('$0.45–$0.60/kWh');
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
  const live = s.live('ChargePoint');
  const old = cards(page).first(), recent = cards(page).filter({ hasText: 'Example Charge' });
  await expect(old.locator('summary')).toContainText('Price is 7 months old');
  await expect(recent).not.toContainText('old');
  await expect(old.getByRole('link', { name: live })).toBeHidden(); // under Details, so Send to Tesla stays the one button
  await old.locator('summary').click();
  await expect(old.getByRole('link', { name: live })).toHaveAttribute('href', 'https://driver.chargepoint.com/mapCenter/40.91/-74.05/18');
  expect((await old.getByRole('link', { name: live }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await recent.locator('summary').click();
  await expect(recent.getByRole('link')).toHaveCount(2);
  const tesla = cards(page).filter({ has: page.getByRole('heading', { name: 'Tesla', exact: true }) }); // every card says Send to Tesla
  await tesla.locator('summary').click();
  await expect(tesla.getByRole('link', { name: s.live('Tesla') })).toHaveAttribute('href', 'https://www.tesla.com/findus?bounds=40.8737,-74.0009,40.8677,-74.0089');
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

test('starts from Hackensack when the phone won’t say, and moves when it does', async ({ page }) => {
  // The phone may repeat a place it read up to ten seconds ago; here every look is a new one.
  await page.addInitScript(() => { const watch = navigator.geolocation.watchPosition.bind(navigator.geolocation); navigator.geolocation.watchPosition = (ok, bad, options) => watch(ok, bad, { ...options, maximumAge: 0 }); });
  const { asked } = await openCharge(page, { phone: false });
  await expect(page.getByText(`${s.off} ${s.from}`)).toBeVisible();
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

test('takes a price you saw, keeps it on this phone only, and lets you change or remove it', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', request => sent.push(request.url() + (request.postData() ?? '')));
  await openCharge(page);
  const card = cards(page).filter({ hasText: 'Placeholder Electric Vehicle Network' }), field = card.getByLabel(s.perKwhLong), session = card.getByLabel(s.sessionLong), min = card.getByLabel(s.perMinuteLong), button = (name: string) => card.getByRole('button', { name, exact: true });
  await expect(card).toContainText('Price not listed');
  await card.locator('summary').click();
  await card.getByRole('button', { name: 'Enter the price you saw' }).click();
  await expect(field).toBeFocused();
  await field.fill('45');
  await button('Save').click();
  await expect(card).toContainText('Type it in dollars, like 0.45.');
  expect((await new AxeBuilder({ page }).include('.charge-list').analyze()).violations).toEqual([]);
  // A fee alone is no price, and the box that needs a look gets the keyboard.
  await field.fill('');
  await session.fill('0.99');
  await button('Save').click();
  await expect(card).toContainText('Type a price per kWh or per minute.');
  await expect(field).toBeFocused();
  await field.fill('0.23');
  await min.fill('12');
  await min.press('Enter');
  await expect(min).toBeFocused();
  await expect(min).toHaveAttribute('aria-invalid', 'true');
  await min.fill('0.02');
  await min.press('Enter');
  await expect(card.locator('summary')).toContainText('~$0.27/kWh');
  await expect(card.locator('summary')).toContainText('You saw this Dec 28 · With fees: $0.23/kWh + $0.99 session fee + $0.02/min');
  await expect(card).toContainText('Saved on this phone.');
  expect((await companies(page)).at(-1)).toBe('Placeholder Electric Vehicle Network'); // it stays put, still open
  await expect(card.getByRole('button', { name: 'Change your price' })).toBeFocused();
  // The next list puts it where it belongs, and it is still there after Dale opens again.
  await page.reload();
  await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click();
  await expect(cards(page).first()).toContainText('Placeholder Electric Vehicle Network');
  await card.locator('summary').click();
  await card.getByRole('button', { name: 'Change your price' }).click();
  await expect(field).toHaveValue('0.23');
  await expect(session).toHaveValue('0.99');
  await expect(min).toHaveValue('0.02');
  await button('Remove').click();
  await expect(card.locator('summary')).toContainText('Price not listed');
  expect(sent.filter(what => /0\.23|made-up-3/.test(what))).toEqual([]);
});

test('takes a place that isn’t available off the list, on this phone only, and puts it back', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', request => sent.push(request.url() + (request.postData() ?? '')));
  await openCharge(page);
  const name = 'Placeholder Electric Vehicle Network', card = cards(page).filter({ hasText: name });
  const mark = async () => { await card.locator('summary').click(); await card.getByRole('button', { name: s.markOff }).click(); };
  await mark();
  // A slip of the thumb is one tap to undo, right where the card was.
  await expect(card).toContainText('is off your list.');
  await expect(card.getByRole('button', { name: s.putBack })).toBeFocused();
  expect((await new AxeBuilder({ page }).include('.charge-list').analyze()).violations).toEqual([]);
  await card.getByRole('button', { name: s.putBack }).click();
  await expect(card.locator('summary')).toContainText('Price not listed');
  await mark();
  await page.reload();
  await page.getByRole('navigation', { name: strings.en.journey.compare }).getByRole('button', { name: 'Charge', exact: true }).click();
  await expect(cards(page)).toHaveCount(named.length - 1);
  await expect(card).toHaveCount(0);
  await page.locator('.charge-gear').click();
  await expect(page.locator('.charge-offs')).toContainText(name);
  expect((await new AxeBuilder({ page }).include('.charge-bar').analyze()).violations).toEqual([]);
  await page.locator('.charge-offs').getByRole('button', { name: s.putBack }).click();
  await expect(card).toHaveCount(1);
  await expect(page.locator('.charge-offs')).toHaveCount(0);
  expect(sent.filter(what => /made-up-3/.test(what))).toEqual([]);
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
  await page.locator('.charge-gear').click();
  const { violations } = await new AxeBuilder({ page }).include('.charge-tab').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(' | ')}`)).toEqual([]);
  for (const [width, size] of [[320, '100%'], [320, '200%'], [390, '200%']] as const) {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, size);
    expect(await page.locator('.charge-tab').evaluate(tab => [...tab.querySelectorAll('*')].filter(el => !el.closest('.sr-only') && el.getBoundingClientRect().right > innerWidth + 1).map(el => el.className || el.tagName)), `${width} ${size}`).toEqual([]);
    for (const button of await page.locator('.charge-tab').locator('button:visible, a.charge-send:visible, a.charge-address:visible, a.charge-live:visible, summary:visible').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  }
});
