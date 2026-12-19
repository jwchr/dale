import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { busCheckStrings } from '../../src/ui/busCheckStrings';
import { commuteBriefingStrings } from '../../src/ui/commuteBriefingStrings';
import { MinutesTile } from '../../src/ui/Dashboard';
import { howSureStrings } from '../../src/ui/howSureStrings';
import { strings } from '../../src/ui/i18n';

it.each([
  ['en', ['Now', 'In 1 minute', 'In 2 minutes', 'In 59 minutes', 'In 1 h 0 min', 'In 5 h 0 min', 'In 7 h 1 min']],
  ['es', ['Ahora', 'En 1 minuto', 'En 2 minutos', 'En 59 minutos', 'En 1 h 0 min', 'En 5 h 0 min', 'En 7 h 1 min']],
] as const)('formats bus countdown minutes and hours (%s)', (lang, labels) => {
  expect([0, 1, 2, 59, 60, 300, 421].map(strings[lang].busCountdown)).toEqual(labels);
});

it.each(['en', 'es'] as const)('shows hours and minutes on the visible countdown tile (%s)', lang => {
  const t = strings[lang];
  const html = renderToStaticMarkup(createElement(MinutesTile, { t, minutes: 300, text: t.busCountdown(300) }));
  // Hours over minutes, like the minutes tile, so a long wait does not squeeze the destination (live check, #480).
  expect(html).toContain('<span class="dep-tile-num">5 h</span>');
  expect(html).toContain('<span class="dep-tile-unit">0 min</span>');
  expect(html).not.toContain('dep-tile-text');
  expect(html).not.toContain('data-now');
  const longer = renderToStaticMarkup(createElement(MinutesTile, { t, minutes: 349, text: t.busCountdown(349) }));
  expect(longer).toContain('>5 h</span>');
  expect(longer).toContain('>49 min</span>');
});

it('rounds the bus tile down like Leave in', () => {
  // The function is private to App.tsx and is shared by the departures and tile views.
  const app = readFileSync(new URL('../../src/ui/App.tsx', import.meta.url), 'utf8');
  expect(app.split('\n').find(line => line.startsWith('function minutesUntil('))).toContain('Math.floor((at - now) / 60_000)');
});

it.each([0, 1, 2])('uses the right English and Spanish plural forms for %i', n => {
  const singular = n === 1;
  const day = singular ? 'day' : 'days', dia = singular ? 'día' : 'días';
  const second = singular ? 'second' : 'seconds', segundo = singular ? 'segundo' : 'segundos';
  expect(strings.en.dataUsage.days(n)).toBe(`in ${n} ${day}`);
  expect(strings.es.dataUsage.days(n)).toBe(`en ${n} ${dia}`);
  for (const [lang, age, departure, sourceAge] of [
    ['en', `${n} ${day} ago`, `${n} matching scheduled ${singular ? 'departure' : 'departures'}.`, `${n} ${second} ago`],
    ['es', `hace ${n} ${dia}`, `${n} ${singular ? 'salida programada que coincide' : 'salidas programadas que coinciden'}.`, `hace ${n} ${segundo}`],
  ] as const) {
    const briefing = commuteBriefingStrings[lang], bus = busCheckStrings[lang];
    expect(briefing.age(n * 1440)).toBe(n === 0 ? (lang === 'en' ? '0 min ago' : 'hace 0 min') : age);
    expect(briefing.scheduled(n)).toContain(departure);
    expect(bus.gpsLive(n).endsWith(sourceAge)).toBe(true);
    expect(bus.predicted(n).endsWith(sourceAge)).toBe(true);
  }
});

const css = readFileSync(new URL('../../src/ui/styles.css', import.meta.url), 'utf8');

it('keeps the rename input and train example select at least 16px', () => {
  for (const selector of ['.rename input', '.rail-preview select']) {
    const rule = css.split(selector + ' {')[1]?.split('}')[0];
    expect(rule).toMatch(/font-size:\s*(?:max\()?16px\b/);
  }
});

it('gives the nearby button room for Spanish and shortens the stop search prompt', () => {
  const rule = css.split('.near-me-row .chip {')[1]?.split('}')[0];
  expect(Number(/padding:\s*8px (\d+)px/.exec(rule ?? '')?.[1])).toBeGreaterThanOrEqual(12);
  expect(strings.es.searchPlaceholder).toBe('Parada o código de 5 dígitos');
});

it.each([
  ['en', 'the lines Dale follows', 'Live buses', /milestone|\bM3\b/i],
  ['es', 'las líneas que sigue Dale', 'Autobuses en vivo', /etapa|\bM3\b/i],
] as const)('uses current route coverage and schedule copy (%s)', (lang, coverage, buses, milestone) => {
  const t = strings[lang];
  expect(howSureStrings[lang].notMeasuredHelp).toContain(coverage);
  expect(t.live.open).toBe(buses);
  expect(t.scheduledOnlyHelp).not.toMatch(milestone);
  expect(t.live.limits).not.toMatch(/train|trenes/i);
});

it('short countdowns of an hour or more read in hours and minutes, in English and Spanish (Neon, #480)', () => {
  expect([0, 1, 59, 60, 180, 421].map(strings.en.inMin)).toEqual(['now', 'in 1 min', 'in 59 min', 'in 1 h 0 min', 'in 3 h 0 min', 'in 7 h 1 min']);
  expect([0, 1, 59, 60, 180, 421].map(strings.es.inMin)).toEqual(['ahora', 'en 1 min', 'en 59 min', 'en 1 h 0 min', 'en 3 h 0 min', 'en 7 h 1 min']);
});
