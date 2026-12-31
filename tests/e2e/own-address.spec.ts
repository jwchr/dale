import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';

// Dale at its two addresses (D147), built the way riders get it with the old one sending phones on. Both are the same published files,
// so both open the same copy here. Phones with an older saved Dale are in tests/unit/sw.test.ts.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
const API = 'https://dale-live.test.workers.dev', NEW = 'https://dale.jeffchristman.com/', OLD = 'https://jwchr.github.io/dale/';
const TRIPS = 'arriba.favorites.v1.g2';
const trip = (id: string, label: string, fromStopId = '2', toStopId = '3') => ({ id, label, fromStopId, toStopId, routeIds: ['10'] });

type Answer = 'file' | 'down' | 'forward';
async function addresses(context: BrowserContext, base: string, answer: (url: URL) => Answer = () => 'file') {
  const missing: string[] = [];
  for (const root of [NEW, OLD]) await context.route(`${root}**`, async route => {
    const url = new URL(route.request().url()), how = answer(url);
    if (how === 'down') return route.abort('failed');
    if (how === 'forward') return route.fulfill({ status: 302, headers: { location: `${OLD}?go=1`, 'access-control-allow-origin': '*' } });
    const path = url.href.slice(root.length);
    try {
      const file = await route.fetch({ url: `${base}/english-test/${path}` });
      // The test server answers a missing file with the front page.
      if (!file.ok() || (/html/.test(file.headers()['content-type'] ?? '') && !/^(bring\.html)?([?#]|$)/.test(path))) missing.push(url.href);
      await route.fulfill({ response: file, headers: { ...file.headers(), 'access-control-allow-origin': '*' } });
    } catch { /* The page went on to the other address before this file came. */ }
  });
  for (const path of ['/v1/live?**', '/v1/departures?**', '/v1/geometry?**']) await context.route(API + path, r => r.abort('failed'));
  await context.route(API + '/v1/schedule', r => r.fulfill({ json: liveDataset }));
  await context.clock.install({ time: NOW });
  return missing;
}
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }));
/** Saves something at an address without opening Dale there. */
async function savedAt(context: BrowserContext, root: string, items: Record<string, unknown>) {
  const page = await context.newPage();
  await page.route(`${root}seed`, r => r.fulfill({ contentType: 'text/html', body: '' }));
  await page.goto(`${root}seed`);
  await page.evaluate(all => { for (const [name, value] of Object.entries(all)) localStorage.setItem(name, JSON.stringify(value)); }, items);
  await page.close();
}
const kept = (page: Page, name: string) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null') as unknown, name);

test('the first opening at the new address brings the saved trips, and leaves no trace of the way', async ({ context, page, baseURL }) => {
  const missing = await addresses(context, baseURL!);
  await savedAt(context, OLD, { [TRIPS]: [trip('2>3', 'To work & back')], 'arriba.settings.v1': { count: 5 }, 'dale.charge.key.v1': 'secret' });
  await page.goto(NEW);
  await expect(page.locator('.dep').first()).toBeVisible();
  expect(page.url()).toBe(NEW);
  expect(await kept(page, TRIPS)).toEqual([trip('2>3', 'To work & back')]);
  expect(await kept(page, 'arriba.settings.v1')).toEqual({ count: 5 });
  expect(await kept(page, 'dale.charge.key.v1')).toBeNull();
  await expect(page.locator('.photo-backdrop')).toBeAttached();
  await page.reload();
  await expect(page.locator('.dep').first()).toBeVisible();
  expect(page.url()).toBe(NEW);
  expect(missing).toEqual([]);
});

test('with the old address out of reach Dale starts, and the next opening adds the trips to what was saved in between', async ({ context, page, baseURL }) => {
  let down = true;
  await addresses(context, baseURL!, url => down && url.href.startsWith(OLD) && url.pathname.endsWith('bring.html') ? 'down' : 'file');
  await savedAt(context, OLD, { [TRIPS]: [trip('2>3', 'Old')], 'arriba.settings.v1': { count: 5, liveMotion: false } });
  await page.goto(NEW);
  await expect(page.locator('.tab[data-tab="household"]')).toBeVisible();
  // A start alone saves no settings: the rider's own would not get in any more.
  expect(await kept(page, 'arriba.settings.v1')).toBeNull();
  await page.evaluate(([name, value]) => localStorage.setItem(name!, value!), [TRIPS, JSON.stringify([trip('3>2', 'New', '3', '2')])]);
  down = false;
  await page.goto(NEW + '?go=1');
  await expect.poll(() => kept(page, TRIPS)).toEqual([trip('3>2', 'New', '3', '2'), trip('2>3', 'Old')]);
  expect(await kept(page, 'arriba.settings.v1')).toEqual({ count: 5, liveMotion: false });
});

test('the old address sends a browser tab on, trips and all', async ({ context, page, baseURL }) => {
  await addresses(context, baseURL!);
  await savedAt(context, OLD, { [TRIPS]: [trip('2>3', 'Mine')] });
  await page.goto(OLD);
  await page.waitForURL(NEW);
  await expect.poll(() => kept(page, TRIPS)).toEqual([trip('2>3', 'Mine')]);
  await expect(page.locator('.dep').first()).toBeVisible();
});

for (const how of ['down', 'forward'] as const) test(`the old address stays a working Dale when the new one is ${how === 'down' ? 'out of reach' : 'a forward again'}`, async ({ context, page, baseURL }) => {
  let asked = 0;
  await addresses(context, baseURL!, url => { if (!url.href.startsWith(NEW)) return 'file'; asked++; return how; });
  await savedAt(context, OLD, { [TRIPS]: [trip('2>3', 'Mine')] });
  await page.goto(OLD);
  await expect(page.locator('.dep').first()).toBeVisible();
  await expect.poll(() => asked).toBe(1);
  await page.waitForTimeout(500);
  expect(page.url()).toBe(OLD);
});

test('an icon of the old address stays there', async ({ context, page, baseURL }) => {
  await context.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { value: true }); });
  let asked = 0;
  await addresses(context, baseURL!, url => { if (url.href.startsWith(NEW)) asked++; return 'file'; });
  await savedAt(context, OLD, { [TRIPS]: [trip('2>3', 'Mine')] });
  await page.goto(OLD);
  await expect(page.locator('.dep').first()).toBeVisible();
  await page.waitForTimeout(500);
  expect([page.url(), asked]).toEqual([OLD, 0]);
});
