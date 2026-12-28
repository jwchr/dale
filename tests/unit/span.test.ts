import { expect, it } from 'vitest';
import { spanEn, spanEnNb, spanEs } from '../../src/ui/span';
import { strings } from '../../src/ui/i18n';

it.each([[0, '0 min', '0 min'], [59, '59 min', '59 min'], [60, '1 hr', '1 h'], [282, '4 hr', '4 h'], [1439, '23 hr', '23 h'], [1440, '1 day', '1 día'], [2880, '2 days', '2 días']])(
  '%i minutes reads "%s" and "%s"', (minutes, en, es) => {
    expect(spanEn(minutes)).toBe(en); expect(spanEs(minutes)).toBe(es); expect(spanEnNb(minutes)).toBe(en.replace(' ', '\u00a0'));
  });

it('never shows an old time in hundreds of minutes', () => {
  expect(strings.en.dash.lastUpdate(282 * 60)).toBe('Last update: 4 hr ago');
  expect(strings.en.gateReceiptAge(282 * 60_000)).toBe('4 hr ago');
  expect(strings.en.rail.live.stale(282)).toBe('Not updated for 4 hr. These times may be out of date.');
});
