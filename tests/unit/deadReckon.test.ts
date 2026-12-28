import { describe, expect, it } from 'vitest';
import { COAST_MS, SETTLE_MAX_MS, SETTLE_MIN_MS, coastMs, driveSpot, lineBearing, roadHeading, settleLeft, settleMs, startDrive, straightHeading, type Heading, type Line } from '../../src/domain/deadReckon';

const AT = Date.parse('2026-12-28T13:00:00Z'), DEG = 111_320, HALF_MILE_SPEED = 0.012; // 12 m a second, about 27 mph
/** A made-up road: 2 km north, then 2 km east. */
const corner = 40.8 + 2000 / DEG, perLon = DEG * Math.cos(corner * Math.PI / 180);
const ROAD: Line = [[40.8, -74, 0], [corner, -74, 2000], [corner, -74 + 2000 / perLon, 4000]];
const heading = (meters: number, at: number, metersPerMs = HALF_MILE_SPEED): Heading => ({ line: ROAD, meters, metersPerMs, at });
/** Meters along the made-up road, measured from the drawn place itself. */
const along = ({ lat, lon }: { lat: number; lon: number }) => lat < corner - 1e-9 ? (lat - 40.8) * DEG : 2000 + (lon + 74) * perLon;

describe('coasting and settling', () => {
  it('starts at the measured speed, eases off, and never passes a minute of travel', () => {
    expect(coastMs(0)).toBe(0);
    expect(coastMs(-5000)).toBe(0);
    expect(coastMs(1000)).toBeCloseTo(1000, -2);
    expect(coastMs(30_000)).toBeCloseTo(23_608, 0);
    expect(coastMs(3_600_000)).toBeLessThanOrEqual(COAST_MS);
  });
  it('works a gap in smoothly between 2 and 20 seconds', () => {
    expect(settleMs(0, HALF_MILE_SPEED)).toBe(SETTLE_MIN_MS);
    expect(settleMs(-60, HALF_MILE_SPEED)).toBeCloseTo(11_250, 0);
    expect(settleMs(900, HALF_MILE_SPEED)).toBe(SETTLE_MAX_MS);
    expect([0, 5000, 10_000, 15_000].map(t => settleLeft(t, 10_000))).toEqual([1, 0.5, 0, 0]);
    expect(settleLeft(0, 0)).toBe(0);
  });
});

describe('a bus on its road between reports', () => {
  it('turns the corner with the road and faces the way it runs', () => {
    const drive = startDrive(heading(1900, AT), AT);
    expect(driveSpot(drive, AT).bearing).toBeCloseTo(0, 0);
    const later = driveSpot(drive, AT + 20_000);
    expect(later.lat).toBeCloseTo(corner, 8);
    expect(along(later)).toBeCloseTo(1900 + HALF_MILE_SPEED * coastMs(20_000), 0);
    expect(later.bearing).toBeCloseTo(90, 0);
    expect(lineBearing(ROAD, 0)).toBeCloseTo(0, 0);
    expect(lineBearing(ROAD, 9999)).toBeCloseTo(90, 0);
  });
  it('goes on from where it is drawn when a report comes before the last gap is closed', () => {
    const first = startDrive(heading(0, AT), AT, { spot: { lat: 40.8, lon: -74.002 } }), now = AT + 4_000, spot = driveSpot(first, now);
    expect(spot.lon).toBeLessThan(-74.0005);
    const second = startDrive(heading(60, now), now, { spot, drive: first });
    expect(driveSpot(second, now).lat).toBeCloseTo(spot.lat, 9);
    expect(driveSpot(second, now).lon).toBeCloseTo(spot.lon, 9);
    expect(driveSpot(second, now + SETTLE_MAX_MS).lon).toBeCloseTo(-74, 9);
  });
  it('stops at the end of the road', () => {
    expect(along(driveSpot(startDrive(heading(3990, AT), AT), AT + 60_000))).toBeCloseTo(4000, 3);
  });
  it('takes a report behind or ahead of the drawn bus without backing up or leaping', () => {
    // At its measured speed it is drawn 283 m on after 30 seconds at 27 mph, and 71 m on at 7 mph.
    for (const [speed, next, age] of [[HALF_MILE_SPEED, 223, 0], [HALF_MILE_SPEED, 420, 0], [HALF_MILE_SPEED, 100, 15_000], [0.003, 20, 0], [0.003, 0, 12_000]] as const) {
      const first = startDrive(heading(0, AT, speed), AT), now = AT + 30_000;
      const second = startDrive(heading(next, now - age, speed), now, { spot: driveSpot(first, now), drive: first });
      let last = along(driveSpot(first, now));
      expect(along(driveSpot(second, now))).toBeCloseTo(last, 3);
      for (let ms = 250; ms <= 45_000; ms += 250) {
        const m = along(driveSpot(second, now + ms));
        expect(m).toBeGreaterThanOrEqual(last - 1e-6);
        expect(m - last).toBeLessThan(3 * HALF_MILE_SPEED * 250);
        last = m;
      }
      // The gap is closed, or nearly so for the slow ones.
      expect(Math.abs(last - (next + speed * coastMs(45_000 + age)))).toBeLessThan(5);
    }
  });
  it('slides back when it has stopped, or when a crawl would take too long', () => {
    for (const [speed, next] of [[0, 200], [0.002, 40]] as const) {
      const first = startDrive(heading(0, AT), AT), now = AT + 30_000, spot = driveSpot(first, now);
      const second = startDrive(heading(next, now, speed), now, { spot, drive: first });
      expect(along(driveSpot(second, now))).toBeCloseTo(along(spot), 3);
      expect(along(driveSpot(second, now + SETTLE_MAX_MS))).toBeCloseTo(next + speed * coastMs(SETTLE_MAX_MS), 3);
    }
  });
  it('counts a gap past the end of the road from the end', () => {
    const first = startDrive(heading(3900, AT), AT), now = AT + 30_000;
    expect(startDrive(heading(3950, now, 0), now, { spot: driveSpot(first, now), drive: first }).gapM).toBeCloseTo(50, 6);
  });
  it('is drawn at once at a report too far away to have been driven', () => {
    const drive = startDrive(heading(3900, AT), AT, { spot: { lat: 40.8, lon: -74 } });
    expect(along(driveSpot(drive, AT))).toBeCloseTo(3900, 3);
  });
  it('glides across to its road when it was drawn off it', () => {
    const spot = { lat: 40.8, lon: -74.001 }, drive = startDrive(heading(0, AT), AT, { spot });
    expect(driveSpot(drive, AT).lon).toBeCloseTo(spot.lon, 8);
    expect(driveSpot(drive, AT + SETTLE_MAX_MS).lon).toBeCloseTo(-74, 8);
  });
});

describe('what the reports say', () => {
  const sample = (meters: number, s: number) => ({ meters, observedAt: AT + s * 1000 });
  it('measures the speed from two reports, in meters left to the last stop', () => {
    expect(roadHeading(ROAD, 4000, [sample(3000, 0), sample(2700, 30)])).toEqual({ line: ROAD, meters: 1300, metersPerMs: 0.01, at: AT + 30_000 });
  });
  it('stands still until a second report gives a speed, and for a speed no bus reaches', () => {
    expect(roadHeading(ROAD, 4000, [sample(3000, 0)])?.metersPerMs).toBe(0);
    expect(roadHeading(ROAD, 4000, [sample(3900, 0), sample(100, 30)])?.metersPerMs).toBe(0);
    expect(roadHeading(ROAD, 4000, [])).toBeUndefined();
  });
  it('moves at the pace of NJ Transit\'s own predictions until a second report comes', () => {
    const at = AT + 1000, stops = [{ meters: 1100, at: at + 5_000 }, { meters: 1900, at: at + 90_000 }, { meters: 2400, at: at + 500_000 }];
    const one = [{ meters: 3000, observedAt: at }];
    // The next stop is too close to say anything about speed; the one after is 900 m on, in 90 seconds.
    expect(roadHeading(ROAD, 4000, one, stops)).toEqual({ line: ROAD, meters: 1000, metersPerMs: 0.01, at });
    expect(roadHeading(ROAD, 4000, one, [{ meters: 3900, at: at + 31_000 }])?.metersPerMs).toBe(0);
    // Its own two reports win over any prediction.
    expect(roadHeading(ROAD, 4000, [...one, { meters: 2850, observedAt: at + 30_000 }], stops)?.metersPerMs).toBeCloseTo(0.005, 8);
  });
  it('goes straight on without a road, and nowhere from one report or none', () => {
    const a = { lat: 40.8, lon: -74, observedAt: AT }, b = { lat: 40.803, lon: -74, observedAt: AT + 30_000 };
    const h = straightHeading([a, b])!;
    expect(driveSpot(startDrive(h, b.observedAt), b.observedAt)).toMatchObject({ lat: 40.803, lon: -74 });
    expect(driveSpot(startDrive(h, b.observedAt), b.observedAt + 10_000).lat).toBeCloseTo(40.803 + 0.0001 * coastMs(10_000) / 1000, 6);
    expect(straightHeading([a])).toBeUndefined();
    expect(straightHeading([])).toBeUndefined();
    expect(straightHeading([a, { ...b, lat: 41.2 }])).toBeUndefined();
  });
});
