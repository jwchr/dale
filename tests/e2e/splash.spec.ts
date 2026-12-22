import { expect, test, type Page } from '@playwright/test';
import { strings } from '../../src/ui/i18n';

test.use({ serviceWorkers: 'block' });

const base = '/?printed=1&now=2026-11-04T07:50';
const forced = `${base}&splash=1`;
const splash = '.dale-splash';
const startMark = 'splash-test-start';
const stillMark = 'splash-test-still';
const endMark = 'splash-test-end';
const videoFile = /\/assets\/opening-9x16-[\w-]+\.mp4$/;
const posterFile = /\/assets\/opening-last-[\w-]+\.webp$/;

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Hold media without errors: native autoplay cannot race the ended/skip assertions.
  await page.route(videoFile, () => {});
  await page.addInitScript(({ splash, startMark, stillMark, endMark }) => {
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(splash)) performance.mark(startMark);
          if (node.matches(`${splash} img`) || node.querySelector(`${splash} img`)) performance.mark(stillMark);
        }
        for (const node of record.removedNodes) {
          if (node instanceof Element && node.matches(splash)) performance.mark(endMark);
        }
      }
    });
    observer.observe(document, { subtree: true, childList: true });
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === 'dale.splash.last') throw new Error('Retired splash key must stay unread');
      return read.call(this, key);
    };
  }, { splash, startMark, stillMark, endMark });
});

async function expectDismissed(page: Page, maxMs: number) {
  await expect(page.locator(splash)).toHaveCount(0, { timeout: maxMs });
  const elapsed = await page.evaluate(({ startMark, endMark }) => {
    return performance.measure('splash-test-lifetime', startMark, endMark).duration;
  }, { startMark, endMark });
  expect(elapsed).toBeLessThanOrEqual(maxMs);
  return elapsed;
}

async function expectShortStill(page: Page) {
  await expectDismissed(page, 3400);
  const elapsed = await page.evaluate(({ stillMark, endMark }) => {
    return performance.measure('splash-still-lifetime', stillMark, endMark).duration;
  }, { stillMark, endMark });
  // Includes the fade, with 200 ms of scheduling allowance on the 1 s deadline.
  expect(elapsed).toBeGreaterThanOrEqual(700);
  expect(elapsed).toBeLessThanOrEqual(1200);
}

for (const lang of ['en', 'es'] as const) test.describe(`opening video (${lang})`, () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((lang) => {
      localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light' }));
    }, lang);
  });

  test('uses hashed muted inline video and fades after ended, revealing the app', async ({ page }) => {
    await page.goto(forced, { waitUntil: 'domcontentloaded' });
    const overlay = page.locator(splash);
    const video = overlay.locator('video');
    await expect(overlay).toHaveAttribute('aria-hidden', 'true');
    await expect(video).toHaveAttribute('src', videoFile);
    // No poster: the last frame must not flash before the first one plays.
    await expect(video).not.toHaveAttribute('poster', /./);
    await expect(video).toHaveAttribute('playsinline', '');
    await expect(video).toHaveAttribute('autoplay', '');
    await expect(video).toHaveAttribute('preload', 'auto');
    await expect(video).toHaveJSProperty('muted', true);
    await expect(video).toHaveJSProperty('controls', false);
    expect(await overlay.textContent()).toBe('');
    expect(await overlay.evaluate((element) => element.contains(document.activeElement))).toBe(false);
    await expect(page.locator('.top')).toBeAttached();
    await video.evaluate((element) => {
      performance.mark('splash-test-ended');
      element.dispatchEvent(new Event('ended'));
    });
    await expect(overlay).toHaveAttribute('data-fading', 'true');
    expect(await overlay.evaluate((element) => getComputedStyle(element).transitionDuration)).toBe('0.3s');
    await expectDismissed(page, 3400);
    const fadeMs = await page.evaluate((endMark) => performance.measure('fade', 'splash-test-ended', endMark).duration, endMark);
    expect(fadeMs).toBeGreaterThanOrEqual(250);
    expect(fadeMs).toBeLessThan(700);
    await page.getByRole('button', { name: strings[lang].dash.tabs.household, exact: true }).click();
    await expect(page.getByRole('heading', { name: strings[lang].language, exact: true })).toBeVisible();
    expect(await page.evaluate((mark) => performance.getEntriesByName(mark).length, startMark)).toBe(1);
  });

  test('caps a never-playing video at 3.2 seconds even when play never settles', async ({ page }) => {
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => new Promise<void>(() => {});
    });
    await page.goto(forced, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(`${splash} video`)).toBeAttached();
    expect(await expectDismissed(page, 3400)).toBeGreaterThanOrEqual(2900);
  });

  test('a stall after playback begins uses the same mount deadline', async ({ page }) => {
    await page.goto(forced, { waitUntil: 'domcontentloaded' });
    await page.locator(`${splash} video`).evaluate((video) => {
      video.dispatchEvent(new Event('playing'));
      video.dispatchEvent(new Event('stalled'));
    });
    expect(await expectDismissed(page, 3400)).toBeGreaterThanOrEqual(2900);
  });

  for (const input of ['tap', 'click', 'key'] as const) test(`${input} skips immediately`, async ({ page }) => {
    await page.goto(forced, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(splash)).toBeAttached();
    if (input === 'key') await expect(page.locator('main button').first()).toBeAttached();
    // A focused app control stops bubbling; capture must still see the key, and the key must not press it.
    const focused = await page.evaluate((input) => {
      let ok = true;
      if (input === 'key') {
        const button = document.querySelector<HTMLButtonElement>('main button')!;
        button.addEventListener('keydown', (event) => event.stopPropagation());
        button.addEventListener('click', () => { (window as unknown as { pressedUnder: boolean }).pressedUnder = true; });
        button.focus();
        ok = document.activeElement === button;
      }
      performance.mark('splash-test-input');
      return ok;
    }, input);
    expect(focused).toBe(true);
    if (input === 'tap') await page.touchscreen.tap(20, 20);
    if (input === 'click') await page.mouse.click(20, 20);
    if (input === 'key') await page.keyboard.press('Enter');
    await expectDismissed(page, 3400);
    expect(await page.evaluate((end) => performance.measure('skip', 'splash-test-input', end).duration, endMark)).toBeLessThan(300);
    if (input === 'key') expect(await page.evaluate(() => (window as unknown as { pressedUnder?: boolean }).pressedUnder ?? false)).toBe(false);
  });

  for (const failure of ['rejected play', 'media error'] as const) test(`${failure} shows the poster for at most one second`, async ({ page }) => {
    if (failure === 'rejected play') await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Test autoplay denial', 'NotAllowedError'));
    });
    await page.goto(forced, { waitUntil: 'domcontentloaded' });
    if (failure === 'media error') await page.locator(`${splash} video`).evaluate((video) => video.dispatchEvent(new Event('error')));
    const image = page.locator(`${splash} img`);
    await expect(image).toHaveAttribute('src', posterFile);
    await expect(image).toHaveAttribute('alt', '');
    await expect(page.locator(`${splash} video`)).toHaveCount(0);
    await expectShortStill(page);
  });

  test('reduced motion shows only the still and never calls play or requests video', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => { if (videoFile.test(request.url())) requests.push(request.url()); });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => { throw new Error('Reduced motion must never play'); };
    });
    await page.goto(forced, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(`${splash} img`)).toHaveAttribute('src', posterFile);
    await expect(page.locator(`${splash} video`)).toHaveCount(0);
    await expectShortStill(page);
    expect(requests).toEqual([]);
  });

  for (const viewport of [{ width: 320, height: 800 }, { width: 1280, height: 720 }]) {
    test(`keeps all artwork contained and centered at ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(forced, { waitUntil: 'domcontentloaded' });
      const image = page.locator(`${splash} img`);
      await expect(image).toHaveJSProperty('naturalWidth', 720);
      const layout = await image.evaluate((image) => {
        const style = getComputedStyle(image);
        const rect = image.getBoundingClientRect();
        return { fit: style.objectFit, position: style.objectPosition, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      });
      expect(layout).toEqual({ fit: 'contain', position: '50% 50%', x: 0, y: 0, ...viewport });
      await info.attach('opening-poster-layout', { body: await page.screenshot(), contentType: 'image/png' });
    });
  }

  test('webdriver without force never mounts or requests splash media', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => {
      if (videoFile.test(request.url()) || posterFile.test(request.url())) requests.push(request.url());
    });
    await page.goto(`${base}&mascot=2`);
    expect(await page.evaluate(() => navigator.webdriver)).toBe(true);
    await page.getByRole('button', { name: strings[lang].dash.tabs.household, exact: true }).click();
    await expect(page.locator(splash)).toHaveCount(0);
    expect(await page.evaluate((mark) => performance.getEntriesByName(mark).length, startMark)).toBe(0);
    expect(requests).toEqual([]);
  });
});
