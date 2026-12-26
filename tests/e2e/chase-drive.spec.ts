import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { roadRouting } from '../../src/data/roadRouting';
import { follow, roadRequest } from '../fixtures/chaseFollow';
import { chasePhone, chaseRoadStops } from '../fixtures/chaseRoads';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

async function mockSpeech(page: Page) {
  await page.addInitScript(() => {
    const speech = { lines: [] as { text: string; lang: string; local?: boolean }[], cancelled: 0 };
    Reflect.set(window, 'driveSpeech', speech);
    const local = { localService: true };
    Object.defineProperty(window, 'speechSynthesis', { value: {
      getVoices: () => [{ lang: 'en-US', localService: false }, { ...local, lang: 'en_US' }, { ...local, lang: 'es_US' }],
      cancel: () => { speech.cancelled++; },
      speak: (line: SpeechSynthesisUtterance) => {
        if (line.text) speech.lines.push({ text: line.text, lang: line.lang, local: line.voice?.localService });
      },
    } });
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: class {
      constructor(public text: string) {}
    } });
  });
}

const speechState = (page: Page) => page.evaluate(() => Reflect.get(window, 'driveSpeech') as {
  lines: { text: string; lang: string; local?: boolean }[]; cancelled: number;
});
const phoneFix = (page: Page, accuracy = 12) =>
  page.evaluate(({ point, accuracy }) => Reflect.get(window, 'chaseTest').update(point.lat, point.lon, 0, accuracy),
    { point: chasePhone, accuracy });

for (const lang of ['en', 'es'] as const) {
  const es = lang === 'es';
  test(`tracks a single stop from either panel, with private, local speech (${lang})`, async ({ page, context }) => {
    const traffic: string[] = [], roadLoads: string[] = [];
    context.on('request', request => traffic.push(request.url(), request.postData() ?? ''));
    page.on('request', request => { if (roadRequest.test(request.url())) roadLoads.push(request.url()); });
    await mockSpeech(page);
    const screen = await follow(page, lang);
    await screen.getByRole('button', { name: es ? 'Alcanzarlo en auto' : 'Catch it by car' }).click();
    const best = screen.locator('.chase-best');
    await expect(best).toContainText('Oak St');
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
    const margin = ((await best.locator('.chase-margin').textContent()) ?? '').match(/^\d+ min (?:to spare|de margen)/)![0];
    const busTime = ((await best.locator('.chase-line').last().textContent()) ?? '').match(/^(?:Bus|Autobús) (.+?) · /)![1]!;
    const roadGraph = readFileSync(new URL('../../public/data/roads.dat', import.meta.url));
    const drivingMinutes = await new Promise<number>((resolve, reject) => {
      const route = roadRouting(answer => {
        const drive = answer.type === 'drive' && answer.result.state === 'ready' && answer.result.drives[0];
        if (drive) resolve(Math.ceil(drive.seconds / 60));
        else reject(new Error('Fixture drive to Oak St unavailable'));
      }, async () => new Response(roadGraph));
      void route({ type: 'load', url: roadLoads[0]! });
      void route({ type: 'drive', id: 1, from: chasePhone, stops: [chaseRoadStops.D3] });
    });

    const launchName = es ? 'Empezar seguimiento' : 'Start tracking';
    const dialog = page.getByRole('dialog', { name: /Oak St/ });
    const back = dialog.getByRole('button', { name: es ? 'Volver' : 'Back' });
    const minutes = dialog.locator('.chase-drive-minutes');
    await best.getByRole('button', { name: /Oak St/ }).click();
    const fromCar = best.getByRole('button', { name: launchName });
    await fromCar.click();
    await expect(dialog.getByRole('heading')).toBeFocused();
    await expect(dialog.locator('.chase-drive-margin')).toHaveText(margin);
    await expect(dialog.locator('.chase-drive-bus')).toContainText(`${es ? 'Autobús en la parada' : 'Bus at the stop'} ${busTime}`);
    await expect(dialog.locator('.chase-drive-bus small')).toHaveText((await best.locator('.earlier-source').textContent())!);
    await expect(dialog.locator('.chase-drive-time')).toContainText(`${es ? 'Manejas' : 'Your drive'} ${drivingMinutes} min + 3 `);
    await expect(dialog.locator('.chase-drive-time')).toContainText(es ? 'Tu ubicación hace' : 'Your location');
    await expect(dialog.locator('.chase-drive-time')).toContainText(es ? /Sin tráfico en vivo \(© OpenStreetMap, .+ 20\d\d\)/ : /No live traffic \(© OpenStreetMap, .+ 20\d\d\)/);
    await expect(dialog.getByRole('button')).toHaveCount(1);
    await expect(dialog.getByRole('link')).toHaveCount(0);
    await expect(dialog.getByRole('status')).toBeEmpty();
    await expect(page.locator('#root')).toHaveAttribute('inert', '');
    await expect.poll(async () => (await speechState(page)).lines).toEqual([
      { text: expect.stringMatching(new RegExp(`^Oak St.*\\. ${margin}$`)), lang: es ? 'es-US' : 'en-US', local: true },
    ]);
    await back.click();
    await expect(fromCar).toBeFocused();

    const next = screen.locator('.follow-stop').filter({ hasText: 'Oak St' });
    await next.getByRole('button', { name: es ? /^Interceptar/ : /^Intercept/ }).click();
    const fromNext = next.getByRole('button', { name: launchName });
    await fromNext.click();
    await expect(dialog.locator('.chase-drive-margin')).toHaveText(margin);
    await expect(minutes).toBeVisible();
    const spokenOn = dialog.getByRole('switch', { name: es ? 'Avisos hablados' : 'Spoken updates' });
    await expect(spokenOn).toHaveText(es ? 'Avisos hablados: sí' : 'Spoken updates: on');
    await expect(spokenOn).toBeChecked();
    const beforeOff = await speechState(page);
    await spokenOn.click();
    await expect(spokenOn).toHaveText(es ? 'Avisos hablados: no' : 'Spoken updates: off');
    await expect(spokenOn).not.toBeChecked();
    expect((await speechState(page)).cancelled).toBeGreaterThan(beforeOff.cancelled);
    await phoneFix(page, 101);
    await expect(minutes).toHaveCount(0);
    await expect(dialog).toContainText(es ? 'Tu ubicación todavía no es lo bastante precisa.' : "Your location isn't exact enough yet.");
    await expect(dialog.locator('.chase-drive-problem')).toContainText(es ? 'No se puede saber si llegarás' : "Can't tell if you'll make it");
    await expect(dialog).not.toContainText(es ? 'Sin tráfico en vivo' : 'No live traffic');
    await expect(dialog.getByRole('status')).toHaveText(es ? 'Se perdió el seguimiento.' : 'Tracking lost.');
    expect((await speechState(page)).lines).toEqual(beforeOff.lines);
    await page.keyboard.press('Escape');
    await expect(fromNext).toBeFocused();
    expect(roadLoads).toHaveLength(1);
    expect(await page.evaluate(() => Reflect.get(window, 'chaseTest').watches)).toBe(1);

    const storage = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
    const speech = JSON.stringify((await speechState(page)).lines);
    for (const value of Object.values(chasePhone).map(String)) {
      for (const request of traffic) expect(request).not.toContain(value);
      expect(storage).not.toContain(value);
      expect(speech).not.toContain(value);
    }
  });
}

test('drops a 31-second-old fix, recovers on a new fix and keeps the stop after the bus passes it', async ({ page }) => {
  let stopIndex = 0;
  const screen = await follow(page, 'en', { liveStop: () => stopIndex });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  const minutes = dialog.locator('.chase-drive-minutes');
  await expect(minutes).toBeVisible();
  await page.clock.fastForward(31_000);
  await expect(dialog).toContainText('Your location is too old.');
  await expect(minutes).toHaveCount(0);
  await phoneFix(page);
  await expect(minutes).toBeVisible();
  await expect(dialog.getByRole('status')).toHaveText('Tracking restored.');

  stopIndex = 3;
  await page.clock.fastForward(31_000);
  await expect(dialog.getByRole('heading')).toContainText('Oak St');
  await expect(dialog.locator('.chase-drive-problem')).toHaveText('The bus has passed this stop.There is no later stop to catch it at.');
  await expect(minutes).toHaveCount(0);
  await expect(dialog.locator('.chase-drive-time')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(screen.getByRole('button', { name: 'Stop using my location' })).toBeFocused();
});

test('a pass worked out from GPS is not credited to the earlier report of the bus at the stop', async ({ page }) => {
  let stopIndex = 0, down = false, gps: 'short' | 'past' | undefined;
  const screen = await follow(page, 'en', { liveStop: () => stopIndex, gps: () => gps, down: () => down });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  await expect(dialog.locator('.chase-drive-minutes')).toBeVisible();
  [stopIndex, gps] = [2, 'short'];
  await page.clock.fastForward(301_000);
  await expect(dialog.locator('.chase-drive-problem')).toHaveText('The bus was reported at this stop.');
  await expect(dialog).toContainText(/NJ Transit report · \d+ sec ago/);
  // Known news about this stop stays through a lost connection, as a pass, a skip and a cancellation do.
  down = true;
  await page.clock.fastForward(31_000);
  await expect(dialog).toContainText(/NJ Transit report · (3\d|4\d|5\d) sec ago/);
  await expect(dialog.locator('.chase-drive-problem')).toHaveText('The bus was reported at this stop.');
  [gps, down] = ['past', false];
  await page.clock.fastForward(31_000);
  await expect(dialog.locator('.chase-drive-problem')).toContainText('The bus has passed this stop.');
  await expect(dialog).toContainText(/Dale’s estimate from NJ Transit GPS · \d+ sec ago/);
});

test('a skipped stop keeps its source and age after the live answers stop', async ({ page }) => {
  let skipped: number[] = [], down = false;
  const screen = await follow(page, 'en', { skipped: () => skipped, down: () => down });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  await expect(dialog.locator('.chase-drive-minutes')).toBeVisible();
  skipped = [2];
  await page.clock.fastForward(31_000);
  await expect(dialog).toContainText('The bus is skipping this stop.');
  await expect(dialog).toContainText(/NJ Transit report · \d+ sec ago/);
  down = true;
  await page.clock.fastForward(180_000);
  await expect(dialog).toContainText('The bus is skipping this stop.');
  await expect(dialog).toContainText(/NJ Transit report · 3 min ago/);
});

test('a cancellation keeps its source and age after the live answers stop, and is announced with the voice off', async ({ page }) => {
  let cancelled = false, down = false;
  await mockSpeech(page);
  const screen = await follow(page, 'en', { cancelled: () => cancelled, down: () => down });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  await expect(dialog.locator('.chase-drive-minutes')).toBeVisible();
  await dialog.getByRole('switch').click();
  await page.evaluate(() => Reflect.get(window, 'chaseTest').fail(1));
  await expect(dialog.getByRole('status')).toHaveText('Tracking lost.');
  cancelled = true;
  await page.clock.fastForward(31_000);
  await expect(dialog.locator('.chase-drive-problem')).toContainText(/cancel/i);
  await expect(dialog.getByRole('status')).toHaveText(/cancel/i);
  await expect(dialog).toContainText(/NJ Transit report · \d+ sec ago/);
  down = true;
  await page.clock.fastForward(180_000);
  await expect(dialog.locator('.chase-drive-problem')).toContainText(/cancel/i);
  await expect(dialog).toContainText(/NJ Transit report · 3 min ago/);
});

test('names a lost location, and says aloud that the bus has passed even with no number showing', async ({ page }) => {
  let stopIndex = 0;
  await mockSpeech(page);
  const screen = await follow(page, 'en', { liveStop: () => stopIndex });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  await expect(dialog.locator('.chase-drive-minutes')).toBeVisible();
  await page.evaluate(() => Reflect.get(window, 'chaseTest').fail(1));
  await expect(dialog.locator('.chase-drive-problem')).toContainText('Location is off for Dale in your phone settings.');
  await expect(dialog).not.toContainText('Waiting for your location');
  const said = async () => (await speechState(page)).lines.map(line => line.text);
  await expect.poll(said).toEqual([expect.stringMatching(/to spare/), expect.stringMatching(/^Tracking lost\. Location is off for Dale/)]);
  stopIndex = 3;
  await page.clock.fastForward(31_000);
  await expect(dialog.locator('.chase-drive-problem')).toContainText('The bus has passed this stop.');
  await page.clock.fastForward(31_000);
  expect((await said()).slice(2)).toEqual([expect.stringMatching(/^Oak St.*\. The bus has passed this stop\. There is no later stop to catch it at\.$/)]);
});

test('says aloud that the bus stopped reporting while the phone has no location either', async ({ page }) => {
  let down = false;
  await mockSpeech(page);
  const screen = await follow(page, 'en', { down: () => down });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  await expect(dialog.locator('.chase-drive-minutes')).toBeVisible();
  await page.evaluate(() => Reflect.get(window, 'chaseTest').fail(1));
  await expect(dialog.locator('.chase-drive-problem')).toContainText('Location is off for Dale in your phone settings.');
  down = true;
  await page.clock.fastForward(180_000);
  await expect(dialog.locator('.chase-drive-problem')).toHaveText('Bus not reporting');
  await page.clock.fastForward(31_000);
  const said = (await speechState(page)).lines.map(line => line.text);
  expect(said.slice(2)).toEqual([expect.stringMatching(/^Oak St.*Bus not reporting/)]);
});

test('a bus that still reports but has no time for this stop is not called missing', async ({ page }) => {
  let noTimes = false;
  await mockSpeech(page);
  const screen = await follow(page, 'en', { noTimes: () => noTimes });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  await best.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  await expect(dialog.locator('.chase-drive-minutes')).toBeVisible();
  noTimes = true;
  await page.clock.fastForward(31_000);
  await expect(dialog.locator('.chase-drive-problem')).toHaveText('NJ Transit has no arrival time for this stop right now.');
  await expect(dialog).not.toContainText('Bus not reporting');
  await expect(dialog).toContainText(/GPS · \d+ sec ago/);
  await expect(dialog.locator('.chase-drive-minutes')).toHaveCount(0);
  await expect.poll(async () => (await speechState(page)).lines.at(-1)?.text).toMatch(/^Oak St.*NJ Transit has no arrival time for this stop right now\.$/);
});

test('offers the later stops once the bus has passed this one', async ({ page }) => {
  let stopIndex = 0;
  const screen = await follow(page, 'en', { liveStop: () => stopIndex });
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  await expect(screen.locator('.chase-best')).toContainText('Oak St');
  const first = screen.locator('.follow-stop').filter({ has: page.getByRole('button', { name: /^Intercept/ }) }).first();
  await first.getByRole('button', { name: /^Intercept/ }).click();
  await first.getByRole('button', { name: 'Start tracking' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Back', exact: true })).toBeVisible();
  stopIndex = 2;
  await page.clock.fastForward(31_000);
  await expect(dialog.locator('.chase-drive-problem')).toHaveText('The bus has passed this stop.');
  await dialog.getByRole('button', { name: 'See later stops', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(screen.locator('.follow-stop').filter({ has: page.getByRole('button', { name: /^Intercept/ }) })).not.toHaveCount(0);
});

test('Back is always in view with 200% text on a phone in portrait and landscape', async ({ page }) => {
  const screen = await follow(page, 'es');
  await screen.getByRole('button', { name: 'Alcanzarlo en auto' }).click();
  const best = screen.locator('.chase-best');
  await best.getByRole('button', { name: /Oak St/ }).click();
  const start = best.getByRole('button', { name: 'Empezar seguimiento' });
  await start.click();
  const dialog = page.getByRole('dialog', { name: /Oak St/ });
  const back = dialog.getByRole('button', { name: 'Volver' });
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 640 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await expect(back).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  }
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(start).toBeFocused();
  // The view is one step of its own: opening it adds one, and closing it with its button takes that one back.
  const steps = () => page.evaluate(() => (history.state as { dale?: number } | null)?.dale ?? 0);
  const before = await steps();
  await start.click();
  await expect.poll(steps).toBe(before + 1);
  await back.click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(steps).toBe(before);
  await expect(start).toBeVisible();
});
