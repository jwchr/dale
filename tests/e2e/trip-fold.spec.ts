import { expect, test } from '@playwright/test';

// Jeff, Dec 22, 2026: "Your trip" repeated the top of the Dashboard, so it is folded to one "Edit my trip" link.
const favorites = [{ id: 'reference', label: 'Hackensack → New York', fromStopId: 'N10', toStopId: 'PABT', routeIds: [] }];
test.use({ serviceWorkers: 'block' });
test('Your trip is one Edit my trip link until tapped, and Close folds it again', async ({ page }) => {
  await page.addInitScript(favorites => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household' }));
    localStorage.setItem('arriba.favorites.v1', JSON.stringify(favorites));
  }, favorites);
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await expect(page.locator('.dep').first()).toBeVisible();
  const link = page.getByRole('button', { name: 'Edit my trip', exact: true });
  await expect(link).toBeVisible();
  await expect(page.locator('.dash-trip')).toHaveCount(0);
  await expect(page.locator('.highway-name')).toHaveCount(0);
  await link.click();
  await expect(page.locator('.dash-trip .highway-name')).toHaveCount(2);
  await expect(page.locator('.dash-trip').getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await page.locator('.dash-trip').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('.dash-trip')).toHaveCount(0);
  await expect(link).toBeVisible();  await expect(link).toBeFocused();
});

// Greptile on #498: names must be fitted when the signs first appear after the tap, and Close must not show while a
// saved Leave-by plan keeps the block open.
test('signs opened from the link are fitted to one line, and a Leave-by plan keeps the block open without Close', async ({ page }) => {
  await page.addInitScript(favorites => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household' }));
    localStorage.setItem('arriba.favorites.v1', JSON.stringify(favorites));
  }, [{ ...favorites[0], leave: { out: { walkMin: 5, cushionMin: 5 } } }]);
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await expect(page.locator('.dash-trip .highway-name')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Edit my trip', exact: true })).toHaveCount(0);
  await expect(page.locator('.dash-trip').getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
});
