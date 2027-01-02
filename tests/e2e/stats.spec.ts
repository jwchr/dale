import { expect, test, type Page } from '@playwright/test';
import { estimateStatsSample, terminalStatsSample, SAMPLE_AT, statsSample, trainStatsSample } from '../helpers/stats';
import { dataStrings } from '../../src/ui/dataStrings';
import { strings, type Lang } from '../../src/ui/i18n';
import { stormStrings } from '../../src/ui/stormStrings';
import { STATS_ESTIMATES_ACCEPT } from '../../src/domain/stats';

const API = 'https://dale-live.test.workers.dev';
test.use({ serviceWorkers: 'block' });

async function openHome(page: Page, lang: Lang, body: unknown, pinned = '2026-12-07T14:16') {
  const t = strings[lang];
  await page.addInitScript(lang => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' })), lang);
  let statsReads = 0;
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  await page.route(API + '/**', route => route.abort('failed'));
  await page.route(API + '/v1/stats', route => { statsReads++; return route.fulfill({ json: body }); });
  await page.goto(`/?printed=1&now=${pinned}`);
  // Lay out with a wide font (Verdana on a Mac, DejaVu Sans on Linux CI), so a layout that only fits the narrow Mac font fails here too.
  await page.addStyleTag({ content: "body { font-family: Verdana, 'DejaVu Sans', sans-serif !important; }" });
  const link = page.getByRole('navigation', { name: t.dash.tabs.label }).getByRole('button', { name: t.dash.tabs.stats, exact: true });
  await expect(link).toBeVisible();
  expect(statsReads).toBe(0);
  return { link, stats: page.locator('main .stats'), reads: () => statsReads };
}

for (const lang of ['en', 'es'] as const) test(`opens Stats with one tap from the main page in ${lang}`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 820 });
  const { link } = await openHome(page, lang, statsSample());
  await link.click();
  await expect(page.getByRole('heading', { level: 1, name: strings[lang].stats.title, exact: true })).toBeVisible();
  await expect(page.locator('main .stats')).toContainText(strings[lang].stats.nowTitle);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: strings[lang].back, exact: true }).click();
  await expect(page.locator('.data-tabs')).toHaveCount(0);
  await expect(link).not.toHaveAttribute('aria-current', 'page');
});

for (const lang of ['en', 'es'] as const) test(`shows live-shaped stats and source dates in ${lang} at 390 px`, async ({ page }, testInfo) => {
  const sample = statsSample();
  await page.setViewportSize({ width: 390, height: 820 });
  const { link, stats } = await openHome(page, lang, sample);
  await link.click();
  const es = lang === 'es';
  await expect.poll(() => stats.getByRole('heading').allTextContents()).toEqual(es
    ? ['Estadísticas', 'En la calle ahora mismo', 'Hoy por hora', 'Millas recorridas hoy (aprox.)', 'Hoy hasta ahora',
      'Sus líneas ayer', 'Autobuses fantasma', 'Programados vs realizados, últimos 7 días', 'Falta a menudo', 'Récords']
    : ['Stats', 'On the road right now', 'Today by hour', 'Miles driven today (about)', 'Today so far',
      'Your lines yesterday', 'Ghost buses', 'Scheduled vs ran, last 7 days', 'Often missing', 'Records']);
  await expect(stats).toContainText(es ? 'Actualizado hace 2 min' : 'Updated 2 min ago');
  await expect(stats.locator('.sm-tile').first()).toContainText('630');
  await expect(stats.getByRole('img')).toHaveAccessibleName(es ? /8 a\.\s?m\. 760/ : /8 AM 760/);
  await expect(stats).toContainText(es ? 'Los días van de 3 a. m. a 3 a. m.' : 'Days run 3 AM to 3 AM');
  await expect(stats).toContainText('131,400');
  await expect(stats).toContainText(es ? 'del camino a la Luna' : 'of the way to the Moon');
  await expect(stats).toContainText(es ? 'Recorridos revisados' : 'Bus runs checked');
  await expect(stats).toContainText(es ? 'Cada viaje cuenta una vez' : 'Each trip counts once');
  await expect(stats.getByRole('button', { name: '165T', exact: true })).toHaveCount(0);
  await expect(stats).toContainText(es ? /9\s*viajes\s*Sin GPS detectado el 6\sdic\s2026, sus líneas/ : /9\s*trips\s*No GPS detected on Dec\s6,\s2026, your lines/);
  await expect(stats).toContainText(es ? 'Más millas en un día' : 'Most miles in a day');
  await expect(stats).toContainText('152,300');
  await expect(stats).toContainText(es ? /Retrasos revisados desde el .+20/ : /Delays checked since .+20/);
  await expect(stats).toContainText(es ? 'solo cuentan días sin datos de GPS faltantes' : 'count only days with no missing GPS data');
  await expect(stats).not.toContainText(es ? 'Día parcial' : 'Partial day');
  await expect(stats.getByRole('row', { name: es ? /Realizados con GPS/ : /Ran with GPS/ })).toContainText('1,018');
  await expect(stats).toContainText('2,041');
  const often = stats.locator('.sm-often');
  await expect(often).toHaveCount(2);
  await expect(often.first()).toContainText(es ? /Ruta 165 · 7:42\s*a\.\s*m\. a Port Authority Bus Terminal/ : /Route 165 · 7:42\s*AM to Port Authority Bus Terminal/);
  await expect(often.first()).toContainText(es ? 'Sin GPS en 4 de las últimas 7 salidas' : 'No GPS on 4 of the last 7 runs');
  await expect(often.nth(1).locator('strong')).toHaveText(es ? /^Ruta 163 · 5:05\s*p\.\s*m\.$/ : /^Route 163 · 5:05\s*PM$/);
  await expect(often.first().locator('.sm-dots i')).toHaveCount(7);
  await expect(often.first().locator('.sm-dots i.miss')).toHaveCount(4);
  await expect(stats.locator('.sm-legend')).toContainText(es ? /No contado como faltante.*Sin GPS detectado/ : /Not counted missing.*No GPS detected/);
  // The region and route chips each stay on one line at 390 px.
  for (const group of await stats.locator('.sm-switch').all())
    await expect.poll(() => group.evaluate(el => new Set(Array.from(el.children, c => (c as HTMLElement).offsetTop)).size)).toBe(1);
  // Every section of the full sample has data; the 164 chip below checks the unavailable text.
  await expect(stats).not.toContainText(es ? 'Aún no disponible' : 'Not available yet');
  await expect(stats).not.toContainText('Mock-up');
  await expect.poll(() => stats.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const tile of await stats.locator('.sm-pair > div').all())
    await expect.poll(() => tile.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // The hour chart opens at its right end, so the latest hour is in view.
  await expect.poll(() => stats.locator('.sm-chart-scroll').evaluate(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1)).toBe(true);
  await stats.screenshot({ path: testInfo.outputPath(`stats-${lang}-390.png`), animations: 'disabled' });
  await stats.getByRole('button', { name: 'Bergen', exact: true }).click();
  await expect(stats.getByRole('button', { name: 'Bergen', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await stats.getByRole('button', { name: '164', exact: true }).click();
  await expect(stats.locator('.sm-section').nth(4)).toContainText(es ? 'Aún no disponible' : 'Not available yet');
  // A route with no data does not show a date for data it does not have.
  await expect(stats.locator('.sm-section').nth(4)).not.toContainText(es ? 'Datos del' : 'Data for');
  await page.addStyleTag({ content: 'html { font-size: 200%; }' });
  await expect.poll(() => stats.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // No Records number spills out of its box at 200% text.
  for (const tile of await stats.locator('.sm-pair > div').all())
    await expect.poll(() => tile.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await stats.screenshot({ path: testInfo.outputPath(`stats-${lang}-390-large.png`), animations: 'disabled' });
});

for (const lang of ['en', 'es'] as const) test(`shows the Miles restart note only in Miles in ${lang} at 390 px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 820 });
  const { link, stats } = await openHome(page, lang, { ...statsSample(), milesRestartAt: SAMPLE_AT });
  await link.click();
  const text = lang === 'en' ? 'Miles leave out a restart at 2:14 PM' : 'Las millas no incluyen un reinicio a las 2:14 p. m.';
  const miles = stats.locator('section').filter({ has: page.getByRole('heading', { name: strings[lang].stats.milesTitle }) });
  await expect(miles.getByText(text, { exact: true })).toBeVisible();
  await expect(stats.getByText(text, { exact: true })).toHaveCount(1);
  await expect(stats).not.toContainText(lang === 'en' ? 'Partial day' : 'Día parcial');
  await expect.poll(() => miles.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await miles.screenshot({ path: testInfo.outputPath(`stats-restart-${lang}-390.png`), animations: 'disabled' });
  await page.addStyleTag({ content: 'html { font-size: 200%; }' });
  await expect(miles.getByText(text, { exact: true })).toBeVisible();
  await expect.poll(() => miles.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await miles.screenshot({ path: testInfo.outputPath(`stats-restart-${lang}-390-large.png`), animations: 'disabled' });
});

test('opens and goes back from the keyboard, including the off state', async ({ page }) => {
  const { link, stats, reads } = await openHome(page, 'en', { statsVersion: 1, state: 'off' });
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(stats.getByRole('status')).toHaveText('Stats are not turned on yet. They start after Dale!’s server update is installed.');
  await page.getByRole('button', { name: strings.en.back, exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(stats).toHaveCount(0);
  await expect(link).toBeVisible();
  expect(reads()).toBe(1);
});

test('shows Spanish off copy', async ({ page }) => {
  const { link, stats } = await openHome(page, 'es', { statsVersion: 1, state: 'off' });
  await link.click();
  await expect(stats.getByRole('status')).toHaveText('Las estadísticas aún no están activadas. Empiezan cuando se instale la actualización del servidor de Dale!');
});

test('rejects an invalid response rather than showing a bad number', async ({ page }) => {
  const { link, stats } = await openHome(page, 'es', { ...statsSample(), statsVersion: 2 });
  await link.click();
  await expect(stats.getByRole('status')).toHaveText('Aún no disponible');
  await expect(stats.locator('.sm-tile')).toHaveCount(0);
});

test('a failed refresh keeps the last good numbers on screen', async ({ page }) => {
  await page.clock.install();
  const { link, stats, reads } = await openHome(page, 'en', statsSample());
  await page.unroute(API + '/v1/stats');
  let served = 0;
  await page.route(API + '/v1/stats', route => served++ === 0 ? route.fulfill({ json: statsSample() }) : route.abort('failed'));
  await link.click();
  await expect(stats.locator('.sm-tile').first()).toBeVisible();
  const before = await stats.locator('.sm-tile').count();
  await page.clock.runFor(61_000);
  await expect.poll(() => served).toBeGreaterThanOrEqual(2);
  await expect(stats.locator('.sm-tile')).toHaveCount(before);
  await expect(stats.getByText('Not available yet', { exact: true })).toHaveCount(0);
  expect(reads()).toBe(0);
});

test('marks a stale source and leaves missing county totals unavailable', async ({ page }) => {
  const body = statsSample();
  body.regions.north = null;
  body.regions.bergen = null;
  const { link, stats } = await openHome(page, 'en', body, '2026-12-07T14:20');
  await link.click();
  await expect(stats.getByRole('status')).toHaveText('Bus GPS data is more than 5 minutes old');
  await expect(stats).toContainText('Updated 6 min ago');
  await expect(stats.locator('.sm-tile').nth(1)).toContainText('Not available yet');
  await stats.getByRole('button', { name: 'North Jersey', exact: true }).click();
  await expect(stats.getByRole('img')).toHaveCount(0);
});

test('names a partial day and shows the 165T chip only when it has data', async ({ page }) => {
  const body = statsSample(), dayStart = Date.parse('2026-12-07T03:00:00-05:00');
  body.gaps = [{ from: dayStart, to: dayStart + 5 * 60_000 }];
  body.yesterday!.routes['165T'] = body.yesterday!.routes['165'];
  body.yesterday!.partial = true;
  const { link, stats } = await openHome(page, 'en', body);
  await link.click();
  await expect(stats).toContainText(/Partial day: missing 3:00\s?am to 3:05\s?am/i);
  await expect(stats).toContainText('Partial day: some GPS readings are missing.');
  await stats.getByRole('button', { name: '165T', exact: true }).click();
  await expect(stats.getByRole('button', { name: '165T', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('falls back to 165 for good when a refresh removes the chosen 165T chip, even if 165T comes back', async ({ page }) => {
  await page.clock.install();
  const first = statsSample();
  first.yesterday!.routes['165T'] = first.yesterday!.routes['165'];
  const { link, stats } = await openHome(page, 'en', first);
  await page.unroute(API + '/v1/stats');
  let served = 0;
  await page.route(API + '/v1/stats', route => route.fulfill({ json: served++ === 1 ? statsSample() : first }));
  await link.click();
  await stats.getByRole('button', { name: '165T', exact: true }).click();
  await page.clock.runFor(61_000);
  await expect.poll(() => served).toBeGreaterThanOrEqual(2);
  await expect(stats.getByRole('button', { name: '165T', exact: true })).toHaveCount(0);
  await expect(stats.getByRole('button', { name: '165', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // The third answer has 165T again: the chip comes back, but 165 stays chosen.
  await page.clock.runFor(61_000);
  await expect(stats.getByRole('button', { name: '165T', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(stats.getByRole('button', { name: '165', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

for (const lang of ['en', 'es'] as const) test(`names the date instead of yesterday from midnight to 3 AM in ${lang}`, async ({ page }) => {
  const { link, stats } = await openHome(page, lang, statsSample(), '2026-12-08T01:30');
  await link.click();
  await expect(stats.getByRole('heading', { name: lang === 'es' ? 'Sus líneas del dom, 6 de dic' : 'Your lines on Sun, Dec 6' })).toBeVisible();
});

for (const lang of ['en', 'es'] as const) test(`shows how good NJ Transit's arrival times were, per line, in ${lang}`, async ({ page }, testInfo) => {
  const es = lang === 'es', sample = { ...statsSample(), estimates: estimateStatsSample() };
  await page.setViewportSize({ width: 390, height: 820 });
  const { link, stats } = await openHome(page, lang, sample);
  await link.click();
  const title = es ? '¿Qué tan buenos son los horarios de llegada de NJ Transit?' : 'How good are NJ Transit’s arrival times?';
  const card = stats.locator('section').filter({ has: page.getByRole('heading', { name: title }) }), boxes = card.locator('.sm-pair > div');
  await expect(card).toContainText(es ? 'Cuando dice que un autobús está a 10 minutos:' : 'When it says a bus is 10 minutes away:');
  await expect(boxes).toHaveText(es
    ? [/^Ayer80%llegó a 3 min o menos de esa horaSuele llegar 1 min después2,714 llegadas revisadas$/,
      /^En 27 días81%llegó a 3 min o menos de esa horaSuele llegar 30 min o más después71,402 llegadas revisadas$/]
    : [/^Yesterday80%came within 3 min of thatUsually came 1 min later2,714 arrivals checked$/,
      /^Over 27 days81%came within 3 min of thatUsually came 30 min or more later71,402 arrivals checked$/]);
  await card.screenshot({ path: testInfo.outputPath(`estimates-${lang}-390.png`), animations: 'disabled' });
  // 99 arrivals are too few for a share, and 100 are enough.
  await stats.getByRole('button', { name: '163', exact: true }).click();
  await expect(boxes.first()).toHaveText(es ? 'AyerAún no hay suficientes revisadas' : 'YesterdayNot enough checked yet');
  await expect(boxes.last()).toContainText(es ? 'Suele llegar a menos de un minuto de esa hora' : 'Usually came within a minute of that');
  await stats.getByRole('button', { name: '164', exact: true }).click();
  await expect(boxes.first()).toContainText('50%');
  await expect(boxes.first()).toContainText(es ? 'Suele llegar 2 min antes' : 'Usually came 2 min earlier');
  await expect(boxes.last()).toContainText(es ? 'Suele llegar 10 min o más antes' : 'Usually came 10 min or more earlier');
  await stats.getByRole('button', { name: '165', exact: true }).click();
  await page.setViewportSize({ width: 320, height: 820 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await card.screenshot({ path: testInfo.outputPath(`estimates-${lang}-320-large.png`), animations: 'disabled' });
});

for (const lang of ['en', 'es'] as const) test(`shows how late each line really gets to Port Authority in ${lang}`, async ({ page }, testInfo) => {
  const es = lang === 'es';
  await page.setViewportSize({ width: 390, height: 820 });
  const { link, stats } = await openHome(page, lang, { ...statsSample(), terminal: terminalStatsSample(), trains: trainStatsSample() });
  await link.click();
  const card = stats.getByRole('region', { name: es ? '¿Qué tan tarde a Port Authority?' : 'How late to Port Authority?', exact: true });
  // Only lines with a number: the 165T and the 166 have none yet.
  await expect(card.locator('tbody tr')).toHaveText(es ? ['16313 min17 min4 min', '1649 minMuy pocosA tiempo', '165104 minA tiempo3 antes'] : ['16313 min17 min4 min', '1649 minToo fewOn time', '165104 minOn time3 early']);
  const fits = () => card.evaluate(el => el.querySelector('table')!.getBoundingClientRect().width <= el.querySelector('.sm-terminal-wrap')!.clientWidth + 0.5);
  const labels = () => card.locator('tbody tr').first().locator('td').evaluateAll(cells => cells.map(cell => getComputedStyle(cell, '::before').content));
  if (es) {
    // Spanish words are longer, so a phone this wide gets a block for each line: no heading row, and every number beside its own label.
    await expect(card.getByRole('columnheader')).toHaveCount(0);
    expect(await labels()).toEqual(['"Mañana, 6 a 10 a. m."', '"Tarde, 4 a 8 p. m."', '"Otras horas"']);
  } else {
    await expect(card.getByRole('columnheader')).toHaveText(['Line', 'Morning6 to 10 AM', 'Evening4 to 8 PM', 'Other hours']);
    expect(await labels()).toEqual(['none', 'none', 'none']);
    // The three columns stay inside the card down to the narrowest phone that still gets them, three-digit minutes included.
    for (const width of [384, 390]) {
      await page.setViewportSize({ width, height: 820 });
      await expect(card.getByRole('columnheader')).toHaveCount(4);
      expect(await fits(), `the table fits at ${width} px`).toBe(true);
    }
    // One pixel narrower there is no room for whole words: the blocks take over.
    await page.setViewportSize({ width: 383, height: 820 });
    await expect(card.getByRole('columnheader')).toHaveCount(0);
    expect(await fits()).toBe(true);
    await page.setViewportSize({ width: 390, height: 820 });
  }
  await expect(card).toContainText(es ? 'medido por Dale! 17 días entre semana' : 'measured by Dale! 17 weekdays, Nov 9, 2026 to Dec 4, 2026, holidays and storm days left out');
  await card.screenshot({ path: testInfo.outputPath(`terminal-${lang}-390.png`), animations: 'disabled' });
  await page.setViewportSize({ width: 320, height: 820 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // No label or number is wider than its cell: side by side they would run into each other, so the number has dropped to its own line.
  expect(await card.evaluate(el => [...el.querySelectorAll('td,th')].every(cell => cell.scrollWidth <= cell.clientWidth + 1))).toBe(true);
  expect(await fits()).toBe(true);
  await card.screenshot({ path: testInfo.outputPath(`terminal-${lang}-320-large.png`), animations: 'disabled' });
});

test('an older server, which sends no Port Authority times, leaves only that card out', async ({ page }) => {
  const { link, stats } = await openHome(page, 'en', { ...statsSample(), trains: trainStatsSample() });
  await link.click();
  await expect(stats.getByRole('region', { name: 'Trains', exact: true })).toBeVisible();
  await expect(stats.getByText('How late to Port Authority?')).toHaveCount(0);
});

test('leaves the rush hour comparison out on a day that had none, such as a weekend', async ({ page }) => {
  const sample = statsSample(), day = sample.yesterday!.routes['165']!;
  day.normal = { runsChecked: day.runsChecked, late5: day.late5, late10: day.late10 };
  day.rush = { runsChecked: 0, late5: 0, late10: 0 };
  const { link, stats } = await openHome(page, 'en', sample);
  await link.click();
  const card = stats.locator('section').filter({ has: page.getByRole('heading', { name: 'Your lines yesterday' }) });
  await expect(card).toContainText('Each trip counts once');
  await expect(card).not.toContainText(/rush hour/i);
  await expect(card).not.toContainText('Not available yet');
});

// Jan 1, 2027: a weekday's buses drive farther than the Moon is away, and the line read "About 109% of the way to the Moon";
// a line whose checked runs were all on time read "Not available yet" for its worst delay.
for (const lang of ['en', 'es'] as const) test(`past the Moon the miles line counts the way back, and no late run is a worst delay of 0, in ${lang}`, async ({ page }) => {
  const sample = statsSample(), day = sample.yesterday!.routes['165']!;
  sample.regions.nj!.miles = 260_405;
  Object.assign(day, { late5: 0, late10: 0, worstDelayMs: null, rush: { runsChecked: 5, late5: 0, late10: 0 }, normal: { runsChecked: 5, late5: 0, late10: 0 } });
  const { link, stats } = await openHome(page, lang, sample);
  await link.click();
  const es = lang === 'es';
  await expect(stats).toContainText(es ? 'Hasta la Luna, y aproximadamente el 9% del camino de vuelta' : 'To the Moon, and about 9% of the way back');
  await expect(stats).not.toContainText(es ? 'del camino a la Luna' : 'of the way to the Moon');
  const card = stats.locator('section').filter({ has: page.getByRole('heading', { name: es ? 'Sus líneas ayer' : 'Your lines yesterday' }) });
  await expect(card.locator('.sm-grid4 > div').last()).toHaveText(es ? /^0\s*min\s*Peor retraso$/ : /^0\s*min\s*Worst delay$/);
});

test('shows only the longer score while the day above it is not scored yet, and one box after the first day', async ({ page }) => {
  const sample = { ...statsSample(), estimates: { ...estimateStatsSample(), date: '2026-12-05' } };
  const { link, stats } = await openHome(page, 'en', sample);
  await link.click();
  const card = stats.locator('section').filter({ hasText: 'How good are NJ Transit’s arrival times?' }), boxes = card.locator('.sm-pair > div');
  await expect(boxes).toHaveCount(1);
  await expect(boxes).toContainText('Over 27 days');
  const one = estimateStatsSample().routes, same = Object.fromEntries(Object.entries(one).map(([route, { day }]) => [route, { day, recent: day }]));
  await page.route(API + '/v1/stats', route => route.fulfill({ json: { ...statsSample(), estimates: { date: '2026-12-06', from: '2026-12-06', days: 1, routes: same } } }));
  await page.reload();
  await link.click();
  await expect(boxes).toHaveCount(1);
  await expect(boxes).toContainText('Yesterday80%');
});

for (const lang of ['en', 'es'] as const) test(`shows and expands both train periods in ${lang} at phone widths`, async ({ page }, testInfo) => {
  const es = lang === 'es';
  await page.setViewportSize({ width: 390, height: 820 });
  const { link, stats } = await openHome(page, lang, { ...statsSample(), trains: trainStatsSample() });
  const requested = page.waitForRequest(r => r.url() === API + '/v1/stats');
  await link.click();
  // The profile every live server knows: one it does not know would cost the page its trains and estimates.
  expect((await requested).headers().accept).toBe(STATS_ESTIMATES_ACCEPT);
  const card = stats.getByRole('region', { name: es ? 'Trenes' : 'Trains', exact: true });
  await expect(card).toBeVisible();
  await expect(card.locator('xpath=preceding-sibling::section[1]')).toContainText(es ? 'Sus líneas ayer' : 'Your lines yesterday');
  await expect(card.getByRole('button', { name: es ? 'Ayer' : 'Yesterday', pressed: true })).toBeVisible();
  const rows = card.locator('details'), first = rows.first();
  await expect(first.locator('summary')).toContainText('North Jersey Coast');
  await expect(first.locator('summary')).toContainText(es ? '99 %' : '99%');
  await expect(first.locator('summary')).toContainText('< 1 min');
  await expect(first.locator('summary')).toContainText('1 min');
  await first.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(first.locator('p')).toBeVisible();
  await expect(first.locator('p')).toHaveText(es
    ? '200 con medición · 3 sin medición · 2 con recorrido acortado · 1 con cancelación'
    : '200 measured · 3 not measured · 2 cut short · 1 canceled');
  const shuttle = rows.filter({ hasText: 'Princeton Shuttle' });
  await expect(shuttle.locator('summary')).toContainText(es ? 'No se sabe' : 'Not known');
  await shuttle.locator('summary').click();
  await expect(shuttle.locator('p')).toHaveText(es
    ? '4 sin medición · Todos los retrasos que envió NJ Transit fueron de exactamente 0 segundos.'
    : '4 not measured · Every delay NJ Transit sent was exactly 0.');
  await expect(card).toContainText(es ? '211 trenes informados por NJ Transit · 1 sin línea indicada · Faltan datos de parte del día'
    : '211 trains NJ Transit reported · 1 with no line given · Some of the day is missing');
  await card.screenshot({ path: testInfo.outputPath(`train-stats-${lang}-390.png`), animations: 'disabled' });

  const week = card.getByRole('button', { name: es ? 'Últimos 7 días' : 'Last 7 days' });
  await week.click();
  await expect(week).toHaveAttribute('aria-pressed', 'true');
  await expect(first).toContainText('6 min');
  await expect(first.locator('p')).toContainText(es ? 'datos conocidos en 3 de 5 días' : 'known for 3 of 5 days');
  await expect(rows.filter({ hasText: 'Main/Bergen County' }).locator('summary')).toContainText(es ? '1 %' : '1%');
  await expect(card).toContainText(es ? '5 de 7 días contados · 2 días parciales' : '5 of 7 days counted · 2 days partial');
  await expect(card.locator('.sm-src')).toContainText(es ? /Datos hasta el 6\sdic\s2026/ : /Data through Dec\s6,\s2026/);
  await page.setViewportSize({ width: 320, height: 820 });
  // The page content, not the bottom menu, whose Spanish words need more than 320 px at 200% in this wide font.
  const tooWide = () => card.evaluate(el => [document.querySelector('main')!, el, ...el.querySelectorAll('summary, .sm-train-name')]
    .filter(node => node.scrollWidth > node.clientWidth).map(node => `${node.className || node.tagName} ${node.scrollWidth} > ${node.clientWidth}`));
  await expect.poll(tooWide).toEqual([]);
  await page.addStyleTag({ content: 'html { font-size: 200%; }' });
  await expect.poll(tooWide).toEqual([]);
  await expect(first.locator('summary')).toContainText('North Jersey Coast');
  await card.screenshot({ path: testInfo.outputPath(`train-stats-${lang}-320-large.png`), animations: 'disabled' });
});

test('dates an older train window and omits the card for an old server', async ({ page }) => {
  await page.clock.install();
  const trains = trainStatsSample();
  trains.yesterday.date = '2026-12-02';
  Object.assign(trains.week, { from: '2026-11-26', through: '2026-12-02' });
  const { link, stats } = await openHome(page, 'en', statsSample());
  await page.unroute(API + '/v1/stats');
  let served = 0;
  await page.route(API + '/v1/stats', route => route.fulfill({ json: served++ === 0 ? { ...statsSample(), trains } : statsSample() }));
  await link.click();
  const card = stats.getByRole('region', { name: 'Trains', exact: true });
  await expect(card.getByRole('button', { name: 'Wed, Dec 2', pressed: true })).toBeVisible();
  await page.clock.runFor(61_000);
  await expect(card).toHaveCount(0);
  await expect(stats.getByRole('heading', { name: 'On the road right now' })).toBeVisible();
});

test('downloads Stats and the saved-data list only on opening, and a failed Stats chunk leaves the app usable', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/\/assets\/(Stats|DataUsage)-.*\.js$/.test(path)) requested.push(path);
  });
  const { link } = await openHome(page, 'en', statsSample());
  expect(requested).toEqual([]);
  await page.route('**/assets/Stats-*.js', route => route.abort());
  await link.click();
  await expect(page.locator('main').getByRole('status')).toHaveText(strings.en.loadingSectionFailed);
  // Only the Stats chunk is asked for. Vite 8.4 preloads the chunk and then imports it, so a failed chunk can be asked for twice.
  expect(requested.length).toBeGreaterThan(0);
  expect(requested.filter(path => !/\/Stats-[^/]*\.js$/.test(path))).toEqual([]);
  await page.getByRole('button', { name: strings.en.back, exact: true }).click();
  await link.click();
  const data = page.getByRole('button', { name: strings.en.dash.dataTabs.recorded, exact: true });
  await data.click();
  await expect.poll(() => requested.some(path => path.includes('/DataUsage-'))).toBe(true);
  await expect(data).toHaveAttribute('aria-pressed', 'true');
});

test('before 5 AM the hour chart says when it starts instead of "Not available yet"', async ({ page }) => {
  const body = statsSample(), at = Date.parse('2026-12-08T03:28:00-05:00');
  body.sourceAt = at; body.generatedAt = at + 60_000; body.serviceDay = '2026-12-08';
  for (const region of Object.values(body.regions)) if (region) { region.hourly = [region.now, ...Array(23).fill(null)]; region.peak = { count: region.now, at }; }
  for (const line of Object.values(body.lines)) if (line) line.firstSeenAt = line.lastSeenAt = at;
  const { link, stats } = await openHome(page, 'en', body, '2026-12-08T03:30');
  await link.click();
  await expect(stats.locator('.sm-section').filter({ hasText: 'Today by hour' })).toContainText('The hours start at 5 AM.');
  await expect(stats.locator('.sm-section').filter({ hasText: 'Today by hour' })).not.toContainText('Not available yet');
});

for (const lang of ['en', 'es'] as const) for (const [width, scale, rows] of [[320, 100, 2], [384, 100, 1], [390, 100, 1], [320, 200, 2], [390, 200, 2]] as const) test(`the four pages behind Stats stay easy to tap and their titles do not jump at ${width} px, ${scale}% text (${lang})`, async ({ page }) => {
  await page.setViewportSize({ width, height: 820 });
  const { link } = await openHome(page, lang, statsSample());
  await link.click();
  await page.evaluate(s => { document.documentElement.style.fontSize = `${s}%`; }, scale);
  const t = strings[lang], words = t.dash.dataTabs;
  const pages = page.locator('.data-tabs button'), title = page.locator('main h1');
  await expect(pages).toHaveText([words.stats, words.recorded, words.data, words.storm]);
  const tops: number[] = [];
  for (const [i, heading] of [t.stats.title, words.recordedTitle, dataStrings[lang].title, stormStrings[lang].title].entries()) {
    await pages.nth(i).click();
    await expect(pages.nth(i)).toHaveAttribute('aria-pressed', 'true');
    await expect(title).toHaveText(heading);
    tops.push((await title.boundingBox())!.y);
    const nav = await page.locator('.data-tabs').evaluate(el => [el.scrollWidth, el.clientWidth]);
    expect(nav[0], `${heading}: the page names fit`).toBeLessThanOrEqual(nav[1]!);
  }
  expect(Math.max(...tops) - Math.min(...tops), JSON.stringify(tops)).toBeLessThanOrEqual(1);
  const boxes = await pages.evaluateAll(items => items.map(item => { const r = item.getBoundingClientRect(); return { top: Math.round(r.top), width: r.width, height: r.height, cut: item.scrollWidth > item.clientWidth }; }));
  expect(new Set(boxes.map(box => box.top)).size).toBe(rows);
  expect(boxes.every(box => box.width >= 44 && box.height >= 44 && !box.cut), JSON.stringify(boxes)).toBe(true);
});
