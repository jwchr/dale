import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Fix } from '../../src/domain/tripProgress';
import { catchStops } from '../../src/domain/catchStop';
import { ChaseCarCard } from '../../src/ui/ChaseCarCard';
import { strings } from '../../src/ui/i18n';

const now = Date.parse('2026-11-04T07:20:00-05:00');
const fixAt = (secondsAgo: number, accuracyM: number): Fix => ({ lat: 40.86, lon: -74.03, at: now - secondsAgo * 1000, accuracyM });

it('shows the age of the location the driving times came from while a newer one is still being worked out', () => {
  const used = fixAt(20, 12), newer = fixAt(1, 30);
  const answer = [{ seconds: 60, metres: 500 }];
  const rows = [{ index: 0, stopId: 'D2', bus: { at: now + 15 * 60_000, source: 'live' as const } }];
  const render = (ready: boolean) => renderToStaticMarkup(createElement(ChaseCarCard, {
    s: strings.en.earlierBuses, id: 'card', now, phone: newer, gps: 'on', reporting: true, hasStops: true,
    drives: ready ? { key: 'trip', fix: used, result: { state: 'ready', mapDate: '2026-12-26T06:41:58Z', drives: answer } } : undefined,
    result: ready ? catchStops({ now, fix: used, stops: { rows, complete: true }, drives: answer }) : undefined,
    retry: () => {}, retryLocation: () => {}, age: (at: number) => `${(now - at) / 1000} sec ago`,
    stopName: () => 'Maple Ave', renderStop: () => null, renderMissed: () => null,
  }));
  expect(render(true)).toContain('Your location: 20 sec ago, within 40 ft');
  expect(render(true)).not.toContain('1 sec ago');
  expect(render(false)).toContain('Your location: 1 sec ago');
  // Each estimate names the road map it came from and that map's own date (Codex, #597).
  expect(render(true)).toContain('normal roads (© OpenStreetMap, Dec 26, 2026)');
  expect(render(false)).not.toContain('OpenStreetMap');
});
