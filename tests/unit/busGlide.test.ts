import { expect, test } from 'vitest';
import { GLIDE_MS, glideAt, glideMeters, glideTime } from '../../src/domain/busGlide';

const a = { lat: 40.8859, lon: -74.0435 }, b = { lat: 40.8869, lon: -74.0425 };

test('distance between two reports matches an independent haversine within 1%', () => {
  const R = 6_371_008.8, rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2;
  const reference = 2 * R * Math.asin(Math.sqrt(h));
  expect(Math.abs(glideMeters(a, b) - reference) / reference).toBeLessThan(0.01);
});

test('a normal step glides for one second', () => { expect(glideTime(a, b, true)).toBe(GLIDE_MS); });

test('the dot jumps instead of gliding when there is nothing honest to animate', () => {
  expect(glideTime(undefined, b, true)).toBe(0);                          // first report
  expect(glideTime(a, a, true)).toBe(0);                                  // has not moved
  expect(glideTime(a, { lat: a.lat + 0.02, lon: a.lon }, true)).toBe(0);  // 2.2 km: a gap in reports
  expect(glideTime(a, { ...b, stale: true }, true)).toBe(0);              // GPS went quiet
  expect(glideTime(a, b, false)).toBe(0);                                 // motion turned off
  expect(glideTime(a, { lat: Number.NaN, lon: b.lon }, true)).toBe(0);
});

test('the dot stays between the two reports and ends exactly on the newest one', () => {
  expect(glideAt(a, b, 0, 1000)).toEqual(a);
  const mid = glideAt(a, b, 500, 1000);
  expect(mid.lat).toBeCloseTo((a.lat + b.lat) / 2, 9); expect(mid.lon).toBeCloseTo((a.lon + b.lon) / 2, 9);
  expect(glideAt(a, b, 1000, 1000)).toEqual(b);
  expect(glideAt(a, b, 5000, 1000)).toEqual(b);   // never past the report
  expect(glideAt(a, b, -50, 1000)).toEqual(a);
  expect(glideAt(a, b, 10, 0)).toEqual(b);
  expect(glideAt(a, b, Number.NaN, 1000)).toEqual(b);
});
