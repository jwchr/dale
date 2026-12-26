import { test, type Page } from '@playwright/test';

// "Your trip" is folded to one "Edit my trip" link on the Dashboard (Jeff, Dec 22, 2026). Tests that work with the
// trip signs, Leave by or the stop sign photo call this so the link is tapped as soon as it shows; the fold itself is
// covered in trip-fold.spec.ts, which does not use it.
export const openTripOnSight = (page: Page) =>
  page.addLocatorHandler(page.getByRole('button', { name: /^(Edit my trip|Editar mi viaje)$/ }), async link => {
    // Two checks started together can both see the link; the second finds it already gone, which is fine.
    await link.click({ timeout: 2_000 }).catch(() => {});
  });

export const useOpenTrip = () => test.beforeEach(async ({ page }) => { await openTripOnSight(page); });
