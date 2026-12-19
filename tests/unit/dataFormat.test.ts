import { expect, it } from 'vitest';
import type { LatestSource } from '../../src/domain/latestReadings';
import { crossingLine, lastTryFailed, readingAge, readingTime } from '../../src/ui/dataFormat';

const now = 1_800_000_000_000;
const source: LatestSource = { name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', items: [] };

it('shows bilingual receipt age, no reading and failure only when it is newer than the last reading', () => {
  const failed = { ...source, receivedAt: now - 179_999, failedAt: now - 500, lastFailure: 'http-error' };
  expect(readingAge(source, now, 'en')).toBe('No reading yet');
  expect(readingAge(source, now, 'es')).toBe('Sin datos todavía');
  expect(readingAge(failed, now, 'en')).toBe('Updated 2 min ago');
  expect(readingAge(failed, now, 'es')).toBe('Actualizado hace 2 min');
  expect(readingAge({ ...source, receivedAt: now + 500 }, now, 'en')).toBe('Updated just now');
  expect(readingAge({ ...source, receivedAt: now + 500 }, now, 'es')).toBe('Actualizado hace un momento');
  expect(lastTryFailed(failed)).toBe(true);
  expect(lastTryFailed({ ...failed, receivedAt: undefined })).toBe(true);
  expect(lastTryFailed({ ...failed, receivedAt: now })).toBe(false);
  expect(lastTryFailed(source)).toBe(false);
});

it('formats crossing, direction and travel time without treating closed or unavailable as a time', () => {
  const item = { crossingDisplayName: 'Sample Tunnel', travelDirection: 'ToNY', routeTravelTime: 12, routeTravelTimeHist: '9' };
  expect(crossingLine(item, 'en')).toBe('Sample Tunnel to NY · 12 min (usually 9)');
  expect(crossingLine(item, 'es')).toBe('Sample Tunnel hacia NY · 12 min (normalmente 9)');
  expect(crossingLine({ ...item, isCrossingClosed: true }, 'en')).toBe('Sample Tunnel to NY · Closed');
  expect(crossingLine({ ...item, isDataAvailable: 'false' }, 'es')).toBe('Sample Tunnel hacia NY · Tiempo de cruce no disponible');
  expect(crossingLine({ ...item, routeTravelTime: 0 }, 'en')).toBe('Sample Tunnel to NY · Travel time unavailable');
});

it('shows Eastern 12-hour times through DST, across midnight, and when the agency sends a clock by itself', () => {
  expect(readingTime('2026-12-18T02:15:00Z', 'en')).toBe('Dec 17, 2026 · 9:15 PM');
  expect(readingTime('2026-07-01T02:15:00Z', 'en')).toBe('Jun 30, 2026 · 10:15 PM');
  expect(readingTime('2026-07-01T02:15:00-04:00', 'es')).toMatch(/2:15 a\. m\.$/);
  expect(readingTime('13:05:00', 'en')).toBe('1:05 PM');
  expect(readingTime('1:05 PM', 'es')).toBe('1:05 p. m.');
});
