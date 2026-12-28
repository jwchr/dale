import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { strings } from '../../src/ui/i18n';
import { expressDataset } from '../helpers/express';

// "Your trip" stays folded, as it is when Jeff opens the app: the line sits right under the buses.
// Keep this intercepted synthetic schedule independent of the production service-worker cache.
test.use({ serviceWorkers: 'block' });
for (const lang of ['en', 'es'] as const) test(`one small line names the next express and when it reaches the city, ${lang}`, async ({ page }) => {
    const ds = expressDataset();
  await page.route('**/data/corridor.json', (route) => route.fulfill({ json: ds }));
  await page.addInitScript((lang) => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'express-preview', label: 'Demo commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: [] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
  }, lang);
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto('/?printed=1&now=2026-11-04T07:00');
  const card = page.locator('article[data-favorite-id="express-preview"]'), cue = card.getByTestId('next-express');
  await expect(card.locator('.dep .route-badge')).toHaveText(['165', '165', '165']);
  await expect(cue).toHaveText(lang === 'en' ? 'Next express 165 7:40 AM, in the city 8:20 AM' : 'Próximo expreso 165 7:40 a. m., en la ciudad 8:20 a. m.');
  await expect(card.locator('.dep-boards + [data-testid="next-express"]')).toBeVisible();
  await expect(cue).not.toContainText(lang === 'en' ? 'Scheduled only' : 'Solo horario');
  expect(await cue.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeLessThan(await card.locator('.dep-time').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize)));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  if (lang === 'en') await page.screenshot({ path: 'test-results/next-express-preview.png', fullPage: true });
  // Once the express enters the main three rows, the extra cue disappears.
  await page.goto('/?printed=1&now=2026-11-04T07:11');
  await expect(cue).toHaveCount(0);
  await expect(card).toContainText(strings[lang].gateTurnpikeExpress);
  await expect(card).not.toContainText('165T'); await expect(card.locator('.dep .route-badge')).toContainText(['165', '165']);
});
