import { expect, test, type Page } from '@playwright/test';
import { SPLASH_LAST_KEY } from '../../src/domain/splash';
import { strings } from '../../src/ui/i18n';

test.use({ serviceWorkers: 'block' });

const base = '/?printed=1&now=2026-11-04T07:50';
const splash = '.dale-splash';
const wordmark = '.dale-splash-wordmark';
const startMark = 'splash-test-start';
const endMark = 'splash-test-end';
const forced = (mascot: number) => `${base}&splash=1&mascot=${mascot}`;
const mascotFile = /\/assets\/mascot-[12]-[\w-]+\.webp$/;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ splash, startMark, endMark }) => {
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element && node.matches(splash)) performance.mark(startMark);
        }
        for (const node of record.removedNodes) {
          if (node instanceof Element && node.matches(splash)) performance.mark(endMark);
        }
      }
    });
    observer.observe(document, { subtree: true, childList: true });
  }, { splash, startMark, endMark });
});

async function expectDismissed(page: Page, maxMs: number) {
  await expect(page.locator(splash)).toHaveCount(0, { timeout: maxMs });
  const elapsed = await page.evaluate(({ startMark, endMark }) => {
    return performance.measure('splash-test-lifetime', startMark, endMark).duration;
  }, { startMark, endMark });
  expect(elapsed).toBeLessThanOrEqual(maxMs);
  return elapsed;
}

for (const [mascot, entry] of [[1, 'drive'], [2, 'drop']] as const) {
  test(`mascot ${mascot} uses its own entrance and reveals the mounted app`, async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (mascotFile.test(path)) requests.push(path);
    });
    await page.goto(forced(mascot), { waitUntil: 'domcontentloaded' });
    const overlay = page.locator(splash);
    const image = overlay.locator('img');
    await expect(overlay).toHaveAttribute('aria-hidden', 'true');
    await expect(image).toHaveAttribute('src', new RegExp(`^/assets/mascot-${mascot}-[\\w-]+\\.webp$`));
    await expect(image).toHaveAttribute('alt', '');
    await expect(image).toBeVisible();
    await expect(overlay.locator(wordmark)).toHaveAttribute('aria-label', 'Dale!');
    await expect(overlay.locator(`${wordmark} .dale-splash-letter`)).toHaveCount(5);

    const scene = await overlay.evaluate((element) => {
      const timing = (node: Element) => {
        const style = getComputedStyle(node);
        return [style.animationName, style.animationDelay, style.animationDuration];
      };
      const app = document.querySelector('.top');
      return {
        appMounted: Boolean(app?.getBoundingClientRect().height),
        tookFocus: element.contains(document.activeElement),
        entry: timing(element.querySelector('img')!),
        letters: [...element.querySelectorAll('.dale-splash-letter')].map(timing),
        fade: timing(element),
      };
    });
    expect(scene.appMounted).toBe(true);
    expect(scene.tookFocus).toBe(false);
    expect(scene.entry).toEqual([`dale-splash-${entry}`, '0s', '0.6s']);
    expect(scene.letters).toEqual(['0.3s', '0.385s', '0.47s', '0.555s', '0.64s'].map((delay) => ['dale-splash-pop', delay, '0.26s']));
    expect(scene.fade).toEqual(['dale-splash-out', '0.9s', '0.3s']);

    await expectDismissed(page, 1500);
    const t = strings.en;
    await page.getByRole('button', { name: t.dash.tabs.household, exact: true }).click();
    await expect(page.getByRole('heading', { name: t.skin, exact: true })).toBeVisible();
    expect(await page.evaluate((mark) => performance.getEntriesByName(mark).length, startMark)).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatch(new RegExp(`^/assets/mascot-${mascot}-[\\w-]+\\.webp$`));
  });
}

test('fresh reloads alternate saved picks', async ({ page }) => {
  await page.goto(`${base}&splash=1`, { waitUntil: 'domcontentloaded' });
  const first = await page.locator(`${splash} img`).getAttribute('data-mascot');
  expect(['1', '2']).toContain(first);
  expect(await page.evaluate((key) => localStorage.getItem(key), SPLASH_LAST_KEY)).toBe(first);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const other = first === '1' ? '2' : '1';
  await expect(page.locator(`${splash} img`)).toHaveAttribute('data-mascot', other);
  expect(await page.evaluate((key) => localStorage.getItem(key), SPLASH_LAST_KEY)).toBe(other);
});

test('a denied storage write falls back to a random pick', async ({ page }) => {
  await page.addInitScript((key) => {
    Math.random = () => 0.75;
    const write = Storage.prototype.setItem;
    write.call(localStorage, key, '2');
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException('Test storage denial', 'QuotaExceededError');
      write.call(this, name, value);
    };
  }, SPLASH_LAST_KEY);
  await page.goto(`${base}&splash=1`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator(`${splash} img`)).toHaveAttribute('data-mascot', '2');
});

for (const input of ['tap', 'click', 'key'] as const) {
  test(`${input} skips the splash immediately`, async ({ page }) => {
    await page.goto(forced(1), { waitUntil: 'domcontentloaded' });
    await expect(page.locator(splash)).toBeAttached();
    await page.evaluate(() => performance.mark('splash-test-input'));
    if (input === 'tap') await page.touchscreen.tap(20, 20);
    if (input === 'click') await page.mouse.click(20, 20);
    if (input === 'key') await page.keyboard.press('Escape');
    await expectDismissed(page, 1500);
    expect(await page.evaluate((end) => performance.measure('splash-test-skip', 'splash-test-input', end).duration, endMark)).toBeLessThan(300);
  });
}

test('reduced motion holds a still scene before its shorter fade', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(forced(2), { waitUntil: 'domcontentloaded' });
  const animations = await page.locator(splash).evaluate((element) => ({
    fade: getComputedStyle(element).animationDelay,
    moving: [element.querySelector('img')!, ...element.querySelectorAll('.dale-splash-letter')]
      .map((node) => getComputedStyle(node).animationName),
  }));
  expect(animations).toEqual({ fade: '0.4s', moving: Array(6).fill('none') });
  expect(await expectDismissed(page, 1000)).toBeGreaterThanOrEqual(400);
});

test('webdriver without the force flag never mounts or requests a splash', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => {
    if (mascotFile.test(new URL(request.url()).pathname)) requests.push(request.url());
  });
  await page.goto(`${base}&mascot=2`);
  expect(await page.evaluate(() => navigator.webdriver)).toBe(true);
  await page.getByRole('button', { name: strings.en.dash.tabs.household, exact: true }).click();
  expect(await page.evaluate((mark) => performance.getEntriesByName(mark).length, startMark)).toBe(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), SPLASH_LAST_KEY)).toBeNull();
  expect(requests).toEqual([]);
});

test('an aborted mascot request leaves the wordmark and hides the broken image', async ({ page }) => {
  await page.route(/\/assets\/mascot-1-[\w-]+\.webp$/, (route) => route.abort());
  const failed = page.waitForEvent('requestfailed', (request) => /\/assets\/mascot-1-[\w-]+\.webp$/.test(request.url()));
  await page.goto(forced(1), { waitUntil: 'domcontentloaded' });
  await failed;
  await expect(page.locator(wordmark)).toBeVisible();
  await expect(page.locator(`${splash} img`)).toBeHidden();
  await expectDismissed(page, 1500);
});

test('a mascot arriving after the 350 ms deadline stays hidden', async ({ page }) => {
  await page.route(/\/assets\/mascot-2-[\w-]+\.webp$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 425));
    await route.continue();
  });
  await page.goto(forced(2), { waitUntil: 'domcontentloaded' });
  const image = page.locator(`${splash} img`);
  await expect(image).toBeHidden();
  await expect(image).toHaveJSProperty('naturalHeight', 560, { timeout: 1000 });
  await expect(image).toBeHidden();
  await expectDismissed(page, 1500);
});
