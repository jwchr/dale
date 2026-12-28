import { expect, test } from 'vitest';
import { GLIDE_MS, glideAt, glideMeters, glideTime, quietSpot } from '../../src/domain/busGlide';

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
  expect(glideTime(a, { ...b, stale: 'A@1' }, true)).toBe(0);              // GPS went quiet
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

test('a bus that goes quiet stands where it was drawn driving, never back at its report', () => {
  const report = { lat: 40.7701, lon: -74.0301 }, drawn = { lat: 40.7651, lon: -74.0221 };   // about 870 m on
  expect(quietSpot(report, 'A@1')).toEqual(report);                    // nothing drawn yet: its report's own place
  expect(quietSpot(report, 'A@1', drawn)).toEqual(drawn);
  expect(quietSpot({ ...report }, 'A@1')).toEqual(drawn);   // the same quiet report on another map, or after coming back
  // Another bus at the same place, or this one back there later, stands at its own report (Codex on #679).
  expect(quietSpot(report, 'B@1')).toEqual(report);
  expect(quietSpot(report, 'A@2')).toEqual(report);
});

test('a drawn place too far from the report is not this drive, so the bus stands at its report', () => {
  const report = { lat: 40.9001, lon: -74.1001 };
  expect(quietSpot(report, 'C@1', { lat: report.lat + 0.04, lon: report.lon })).toEqual(report); // 4.5 km
  // A highway bus at 56 mph is drawn about 2.4 km past its last report by the time it goes gray (Codex on #679).
  const highway = { lat: report.lat + 2437 / 111_320, lon: report.lon };
  expect(quietSpot(report, 'D@1', highway)).toEqual(highway);
});
