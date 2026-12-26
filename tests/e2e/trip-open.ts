import { test, type Page } from '@playwright/test';

// "Your trip" is folded to one "Edit my trip" link on the Dashboard (Jeff, Dec 22, 2026). Tests that work with the
// trip signs, Leave by or the stop sign photo call this so the link is tapped as soon as it shows; the fold itself is
// covered in trip-fold.spec.ts, which does not use it.
//
// The page itself watches for the link. Playwright's addLocatorHandler is not used: when two checks start together
// (Promise.all) both can start the handler, and the first then waits for an answer that never comes.
export const openTripOnSight = (page: Page) => page.addInitScript(() => {
  const open = () => {
    for (const button of document.querySelectorAll('button')) if (/^(Edit my trip|Editar mi viaje)$/.test(button.textContent?.trim() ?? '')) button.click();
  };
  new MutationObserver(open).observe(document, { childList: true, subtree: true, characterData: true });
});

export const useOpenTrip = () => test.beforeEach(async ({ page }) => { await openTripOnSight(page); });
