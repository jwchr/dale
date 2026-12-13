import { expect, test } from '@playwright/test';
import { strings } from '../../src/ui/i18n';

test.use({ serviceWorkers: 'block' });

// A new screen opens at its top, and Back returns to the spot the rider left (Dec 13, 2026 review:
// tapping a bus far down a long list used to open the next screen scrolled part way down).
test('a new screen opens at the top and Back restores the place in the list', async ({ page }) => {
  const t = strings.en;
  // A short screen, so the saved trip's list always needs scrolling.
  await page.setViewportSize({ width: 360, height: 420 });
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'clean', theme: 'light' })));
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await page.getByRole('button', { name: t.findStop, exact: true }).first().click();
  await page.getByRole('searchbox').fill('irvington');
  await page.getByRole('button', { name: /Irvington St\./ }).first().click();
  await page.getByRole('button', { name: /Port Authority Bus Terminal/i }).first().click();
  await page.getByRole('button', { name: t.selection.save, exact: true }).first().click();

  const far = page.locator('.dep').last();
  await far.scrollIntoViewIfNeeded();
  const left = await page.evaluate(() => window.scrollY);
  expect(left).toBeGreaterThan(100);
  // No wait here: a quick tap right after scrolling must still be remembered.
  await far.click();
  await expect(page.locator('.app header [data-back]')).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  await page.locator('.app header [data-back]').click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(left - 40);
  expect(await page.evaluate(() => window.scrollY)).toBeLessThan(left + 40);
});
