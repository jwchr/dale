import { describe, expect, it } from 'vitest';
import reference from '../fixtures/math-reference.json';
import { distanceM } from '../../src/domain/direction';
import { localHour, localYmd, serviceTimeToInstant, tzOffsetMinutes } from '../../src/domain/time';

// Independent answers from scripts/math-reference.py (geographiclib WGS84 and Python zoneinfo).
// Dale never computes these values itself here; regenerate with the command at the top of that script.
const zone = 'America/New_York';

describe('distances match the WGS84 ellipsoid', () => {
  // Haversine on a 6,371 km sphere measured -0.25% to +0.13% of WGS84 for North Jersey and Manhattan
  // (40.7 to 40.95 degrees north), so 0.3% is the limit. That is under 1 m on a 250 m walk radius.
  const TOLERANCE = 0.003;
  it.each(reference.pairs.map(p => [`${p.a} to ${p.b}`, p] as const))('%s', (_name, p) => {
    const m = distanceM({ lat: p.lat1, lon: p.lon1 }, { lat: p.lat2, lon: p.lon2 });
    expect(Math.abs(m - p.m) / p.m).toBeLessThanOrEqual(TOLERANCE);
    expect(distanceM({ lat: p.lat2, lon: p.lon2 }, { lat: p.lat1, lon: p.lon1 })).toBeCloseTo(m, 6);
  });
});

describe('GTFS times match zoneinfo to the millisecond', () => {
  // GTFS counts from noon minus 12 hours, so on clock-change days 1:00 is not one hour after 0:00 on the wall.
  it('gtfs base across both clock changes, past midnight and New Year', () => {
    const wrong = reference.gtfs.filter(r => serviceTimeToInstant(r.date, r.seconds, zone, 'gtfs') !== r.ms);
    expect(wrong).toEqual([]);
  });

  it('wall base (printed timetable) across both clock changes', () => {
    const wrong = reference.wall.filter(r => serviceTimeToInstant(r.date, r.seconds, zone, 'wall') !== r.ms);
    expect(wrong).toEqual([]);
  });
});

describe('local day, hour and offset match zoneinfo', () => {
  it('around both clock changes and New Year', () => {
    const wrong = reference.instants.filter(r =>
      localYmd(r.ms, zone) !== r.ymd || localHour(r.ms, zone) !== r.hour || tzOffsetMinutes(r.ms, zone) !== r.offset);
    expect(wrong).toEqual([]);
  });
});
