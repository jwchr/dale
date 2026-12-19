import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RailPreview } from '../../src/ui/RailPreview';
import { strings } from '../../src/ui/i18n';
import { howSureHourRange, howSureStrings } from '../../src/ui/howSureStrings';
import { railEs } from '../../src/ui/railStrings';

describe('RailPreview sample clocks', () => {
  it('uses the Spanish 12-hour style in Spanish', () => {
    const html = renderToStaticMarkup(createElement(RailPreview, { station: 'anderson', direction: 'outbound', t: strings.es, lang: 'es' }));
    expect(html).toMatch(/\d{1,2}:\d{2}\s?[ap]\. m\./);
    expect(html).not.toMatch(/[ap]\.m\./);
    expect(html).not.toMatch(/\d{1,2}:\d{2}\s?[AP]M/);
  });

  it('keeps AM and PM in English', () => {
    const html = renderToStaticMarkup(createElement(RailPreview, { station: 'anderson', direction: 'outbound', t: strings.en, lang: 'en' }));
    expect(html).toMatch(/\d{1,2}:\d{2}\s?[AP]M/);
  });
  it('ends the Spanish connection sentence with one period after "a. m."', () => {
    const text = railEs.connection('6:09 a. m.', '6:16 a. m.', 7);
    expect(text).toContain('sale a las 6:16 a. m. 7 min');
    expect(text).not.toMatch(/\.\./);
  });
});

describe('Spanish sentences that end with a clock time', () => {
  it('never print two periods after "a. m." / "p. m."', () => {
    const es = strings.es;
    expect(es.leave.arriveNone('8:00 a. m.')).toBe('Ningún autobús del horario al que puedas llegar tiene llegada prevista a más tardar a las 8:00 a. m.');
    expect(es.progress.yourStopScheduled('1:05 p. m.')).toBe('Tu parada: prevista a la 1:05 p. m.');
    expect(strings.en.leave.arriveNone('8:00 AM')).toMatch(/8:00 AM\.$/);
  });
  it('How sure pooled line ends with one period after a Spanish clock range', () => {
    const range = howSureHourRange(14, 'es');
    expect(range.endsWith('.')).toBe(true);
    const line = howSureStrings.es.pooled(14, 'autobuses de sábado', range);
    expect(line).not.toMatch(/\.\.$/);
    expect(line.endsWith('.')).toBe(true);
    expect(howSureStrings.en.pooled(14, 'Saturday buses', howSureHourRange(14, 'en'))).toMatch(/PM\.$/);
  });
});

it.each(['en', 'es'] as const)('only shows the preview-only disclosure when live trains are off (%s)', lang => {
  const t = strings[lang];
  const props = { station: 'anderson', direction: 'outbound', lang, t } as const;
  const preview = renderToStaticMarkup(createElement(RailPreview, props));
  expect(preview).toContain(t.rail.availability);
  const checking = renderToStaticMarkup(createElement(RailPreview, { ...props, liveEnabled: true }));
  expect(checking).not.toContain(t.rail.availability);
  const unavailable = renderToStaticMarkup(createElement(RailPreview, {
    ...props, liveEnabled: true, live: [{ state: 'unavailable', station: 'AS' }],
  }));
  expect(unavailable).toContain(t.rail.live.unavailable);
  expect(unavailable).not.toContain(t.rail.availability);
  const now = Date.parse('2027-05-14T22:00:00Z');
  const live = renderToStaticMarkup(createElement(RailPreview, {
    ...props, now, live: [{ state: 'ok', station: 'AS', receivedAt: now, stale: false, departures: [] }],
  }));
  expect(live).toContain(t.rail.live.badge);
  expect(live).not.toContain(t.rail.availability);
});
