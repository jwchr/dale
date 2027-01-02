import { describe, expect, it } from 'vitest';
import { DRIVE_ENDS_MS, FULL_PACE_MS, PLACE_AGE_MS, closing, drivenMs, driveSpot, eased, easing, lineBearing, onwardMs, openShare, roadHeading, startDrive, straightHeading, type Heading, type Line } from '../../src/domain/deadReckon';

const AT = Date.parse('2026-12-28T13:00:00Z'), DEG = 111_320, HALF_MILE_SPEED = 0.012; // 12 m a second, about 27 mph
/** A made-up road: 2 km north, then 2 km east. */
const corner = 40.8 + 2000 / DEG, perLon = DEG * Math.cos(corner * Math.PI / 180);
const ROAD: Line = [[40.8, -74, 0], [corner, -74, 2000], [corner, -74 + 2000 / perLon, 4000]];
const heading = (meters: number, at: number, metersPerMs = HALF_MILE_SPEED): Heading => ({ line: ROAD, meters, metersPerMs, at, placeAge: PLACE_AGE_MS });
/** Meters along the made-up road, measured from the drawn place itself. */
const along = ({ lat, lon }: { lat: number; lon: number }) => lat < corner - 1e-9 ? (lat - 40.8) * DEG : 2000 + (lon + 74) * perLon;

describe('driving on and closing a gap', () => {
  it('drives at full pace for 75 seconds, then rolls to a stop at two minutes', () => {
    expect([-5000, 0, 1000, FULL_PACE_MS].map(drivenMs)).toEqual([0, 0, 1000, FULL_PACE_MS]);
    expect(drivenMs(80_000)).toBeLessThan(80_000);
    expect(drivenMs(DRIVE_ENDS_MS)).toBe(97_500);
    expect(drivenMs(3_600_000)).toBe(97_500);
  });
  it('closes a gap over at least 15 seconds, never at more than twice the pace, nor by backing up', () => {
    const length = (ahead: number) => closing(ahead, Math.abs(ahead), HALF_MILE_SPEED, 0, AT).length;
    expect(closing(0, 0, HALF_MILE_SPEED, 0, AT).length).toBe(0);
    expect(length(-60)).toBe(15_000);
    expect(length(60)).toBe(15_000);
    expect(length(-480) * HALF_MILE_SPEED).toBeCloseTo(480, 6);
    expect(length(480) * 0.65 * HALF_MILE_SPEED).toBeCloseTo(480, 6);
    // Far behind, it still catches up no faster than that, so it never races.
    expect(length(-1400) * HALF_MILE_SPEED).toBeCloseTo(1400, 6);
  });
  it('counts a gap in driven time, and on the clock for a standing bus', () => {
    const moving = closing(-60, 60, HALF_MILE_SPEED, 10_000, AT), standing = closing(60, 60, 0, 10_000, AT);
    expect([10_000, 17_500, 25_000, 90_000].map(driven => openShare(moving, driven, AT))).toEqual([1, 0.5, 0, 0]);
    expect([0, 45_000, 90_000].map(ms => openShare(standing, 10_000, AT + ms))).toEqual([1, 0.5, 0]);
  });
});

describe('easing a moving bus onto a new report (Jeff, Jan 1, 2027)', () => {
  const PACE = 0.01; // 10 m a second
  /** How much faster than its estimate it is drawn, in meters a millisecond: how fast the meters it is ahead grow. */
  const extra = (e: ReturnType<typeof easing>, at: number) => (eased(e, at + 100) - eased(e, at)) / 100;

  it('starts at the whole gap, at the speed it was already drawn at, unless it is drawn far ahead (Jeff, Jan 1, 2027: "That sounds like it\'s worse")', () => {
    // Ten seconds of driving is 100 m here. Behind, or no further ahead than that, the speed it had carries over the report. Further
    // ahead, the real bus has most likely stopped: it drops at once to the slowest it may go, a third of its pace, and never stands.
    for (const [gap, fasterBy, starts] of [[90, 0, 0], [-150, 0, 0], [40, 0.002, 0.002], [-40, -0.003, -0.003], [-400, 0.004, 0.004],
      [150, 0, -0.65 * PACE], [101, 0.004, -0.65 * PACE], [100, 0.004, 0.004]] as const) {
      const e = easing(gap, fasterBy, PACE, 30_000);
      expect(eased(e, 30_000)).toBe(gap);
      // A gap that grows is a bus drawn faster than its estimate.
      expect((eased(e, 30_010) - eased(e, 30_000)) / 10).toBeCloseTo(starts, 4);
      expect(eased(e, 20_000)).toBe(gap);
    }
  });

  it('has most of a gap gone in 20 seconds and nearly all of it in a minute', () => {
    // Drawn 150 m behind, it catches up at up to double its pace. Drawn that far ahead, it slows at once and is held back no harder
    // than a third of its pace, so the last of it takes a little longer.
    const behind = easing(-150, 0, PACE, 0), ahead = easing(150, 0, PACE, 0);
    expect(Math.abs(eased(behind, 20_000))).toBeLessThan(150 * 0.35);
    expect(Math.abs(eased(ahead, 20_000))).toBeLessThan(150 * 0.45);
    expect(Math.abs(eased(behind, 60_000))).toBeLessThan(2);
    expect(Math.abs(eased(ahead, 60_000))).toBeLessThan(6);
    // Slowed at once it has given up a fifth of the gap in five seconds. Keeping its speed, it had given up a tenth.
    expect(eased(ahead, 5_000)).toBeLessThan(150 * 0.8);
  });

  it('never has the bus back up or drive over twice its pace, however wide the gap', () => {
    for (const gap of [-1400, -600, -150, -20, 20, 150, 600, 1400]) for (const fasterBy of [-0.02, -0.004, 0, 0.004, 0.02]) {
      const e = easing(gap, fasterBy, PACE, 0);
      for (let at = 0; at < 300_000; at += 500) {
        // Drawn ahead, it is held back to no less than a third of its pace; drawn behind, it catches up at no more than double.
        expect(extra(e, at)).toBeGreaterThan(-0.65 * PACE - 1e-6);
        expect(extra(e, at)).toBeLessThan(PACE + 1e-6);
      }
      expect(Math.abs(eased(e, 600_000))).toBeLessThan(Math.abs(gap) * 0.12 + 1);
    }
  });

  it('lets a crawling bus close its gap at walking pace at least, not never', () => {
    const e = easing(-60, 0, 0.0005, 0);
    expect(Math.abs(eased(e, 60_000))).toBeLessThan(5);
  });
});

describe('the place in a report is older than its time', () => {
  it('draws a moving bus 20 seconds past it, and a standing one right there (Jeff, Dec 31, 2026: "none of the buses passed when they were supposed to pass")', () => {
    expect(along(driveSpot(startDrive(heading(500, AT), AT), AT))).toBeCloseTo(500 + HALF_MILE_SPEED * 20_000, 3);
    expect(along(driveSpot(startDrive(heading(500, AT, 0), AT), AT))).toBeCloseTo(500, 3);
  });
  it('leaves a place worked out from the timetable where it is, since that one is for right now', () => {
    expect(along(driveSpot(startDrive({ ...heading(500, AT), placeAge: undefined }, AT), AT))).toBeCloseTo(500, 3);
  });
  it('catches up with a bus that sped up within three reports', () => {
    // It drove 6 m a second, then 12: the drawn bus is within a bus length of the real one 45 seconds later, without going over twice its pace.
    let drive = startDrive(heading(300, AT, 0.006), AT), last = along(driveSpot(drive, AT));
    for (let s = 1; s <= 60; s++) {
      const now = AT + s * 1000, spot = driveSpot(drive, now), on = along(spot);
      expect(on - last).toBeGreaterThan(0);
      expect(on - last).toBeLessThanOrEqual(0.012 * 1000 * 2 + 0.01);
      last = on;
      if (s % 15 === 0) drive = startDrive(heading(300 + 12 * s, now), now, { spot, drive });
    }
    expect(Math.abs(last - (300 + 12 * 60 + 12 * 20))).toBeLessThan(12);
  });
});

describe('a bus on its road between reports', () => {
  it('turns the corner with the road and faces the way it runs', () => {
    const drive = startDrive(heading(1700, AT), AT);
    expect(driveSpot(drive, AT).bearing).toBeCloseTo(0, 0);
    const later = driveSpot(drive, AT + 20_000);
    expect(later.lat).toBeCloseTo(corner, 8);
    expect(along(later)).toBeCloseTo(1700 + HALF_MILE_SPEED * onwardMs(20_000), 0);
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
    expect(driveSpot(second, now + 90_000).lon).toBeCloseTo(-74, 9);
  });
  it('stops at the end of the road', () => {
    expect(along(driveSpot(startDrive(heading(3990, AT), AT), AT + 60_000))).toBeCloseTo(4000, 3);
  });
  it('never stops, leaps or backs up when a report puts it behind or ahead of where it is drawn (Jeff, Dec 28, 2026)', () => {
    for (const [speed, next, age] of [[HALF_MILE_SPEED, 223, 0], [HALF_MILE_SPEED, 420, 0], [HALF_MILE_SPEED, 100, 15_000], [0.003, 20, 0], [0.003, 0, 12_000]] as const) {
      const first = startDrive(heading(0, AT, speed), AT), now = AT + 30_000;
      const second = startDrive(heading(next, now - age, speed), now, { spot: driveSpot(first, now), drive: first });
      let last = along(driveSpot(first, now));
      expect(along(driveSpot(second, now))).toBeCloseTo(last, 3);
      for (let ms = 250; ms <= 45_000; ms += 250) {
        const m = along(driveSpot(second, now + ms)), pace = (m - last) / 250;
        expect(pace).toBeGreaterThan(0.3 * speed);
        expect(pace).toBeLessThan(Math.max(1.5 * speed, speed + 0.004) + 1e-9);
        last = m;
      }
    }
  });
  it('keeps the speed it is drawn at when a report comes, and eases onto it, like the live map (Jeff, Jan 2, 2027: "Yes, smooth them")', () => {
    // Drawn 90 m ahead of the new report's own estimate, then 90 m behind one: closing that evenly, its speed stepped by half at once.
    for (const off of [-90, 90]) {
      const first = startDrive(heading(0, AT), AT), now = AT + 30_000, drawn = driveSpot(first, now);
      const second = startDrive(heading(along(drawn) - HALF_MILE_SPEED * PLACE_AGE_MS + off, now), now, { spot: drawn, drive: first });
      const speed = (from: number) => (along(driveSpot(second, now + from + 250)) - along(driveSpot(second, now + from))) / 250;
      expect(second.ease).toBeDefined();
      expect(Math.abs(speed(0) - HALF_MILE_SPEED)).toBeLessThan(0.05 * HALF_MILE_SPEED);
      // It works the gap in as it drives on: most of it within 20 seconds, nearly all within a minute.
      const open = (ms: number) => Math.abs(along(driveSpot(second, now + ms)) - (along(drawn) + off + HALF_MILE_SPEED * ms));
      expect(open(0)).toBeCloseTo(90, 3);
      expect(open(20_000)).toBeLessThan(45);
      expect(open(60_000)).toBeLessThan(3);
    }
  });
  it('closes a gap across the map and the gap along the road evenly together, as before, while the first is still open', () => {
    const first = startDrive(heading(0, AT), AT, { spot: { lat: 40.8, lon: -74.002 } }), now = AT + 4_000, spot = driveSpot(first, now);
    const second = startDrive(heading(60, now), now, { spot, drive: first });
    expect(second.ease).toBeUndefined();
    expect(second.gap!.lon).toBeLessThan(-0.0005);
    expect(driveSpot(second, now + 8_000).lon).toBeGreaterThan(spot.lon);
    expect(driveSpot(second, now + 8_000).lon).toBeLessThan(-74);
    // Once that gap is closed, the next report is eased onto.
    const later = now + 30_000, third = startDrive(heading(500, later), later, { spot: driveSpot(second, later), drive: second });
    expect(third.gap).toBeUndefined();
    expect(third.ease).toBeDefined();
  });
  it('never backs up, nor races, a bus drawn far ahead on both counts (CodeRabbit, #754)', () => {
    // Drawn 400 m up the road from its first report, a gap across the map that closes as slowly as it may; then a report has it
    // 250 m further back still. Eased on top of that closing, it was drawn going backward.
    const first = startDrive(heading(500, AT), AT, { spot: { lat: 40.8 + (500 + HALF_MILE_SPEED * PLACE_AGE_MS + 400) / DEG, lon: -74 } }), now = AT + 4_000;
    const second = startDrive(heading(300, now), now, { spot: driveSpot(first, now), drive: first });
    expect(second.ease).toBeUndefined();
    const places = Array.from({ length: 91 }, (_, i) => along(driveSpot(second, now + i * 1000)));
    for (let i = 1; i < places.length; i++) {
      expect(places[i]! - places[i - 1]!, `second ${i}`).toBeGreaterThanOrEqual(0);
      expect(places[i]! - places[i - 1]!, `second ${i}`).toBeLessThanOrEqual(2 * HALF_MILE_SPEED * 1000 + 1e-6);
    }
    // And one far behind on both counts catches up at no more than twice its pace.
    const back = startDrive(heading(500, AT), AT, { spot: { lat: 40.8 + (500 + HALF_MILE_SPEED * PLACE_AGE_MS - 400) / DEG, lon: -74 } });
    const ahead = startDrive(heading(800, now), now, { spot: driveSpot(back, now), drive: back }), behind = Array.from({ length: 91 }, (_, i) => along(driveSpot(ahead, now + i * 1000)));
    for (let i = 1; i < behind.length; i++) {
      expect(behind[i]! - behind[i - 1]!, `second ${i}`).toBeGreaterThanOrEqual(0);
      expect(behind[i]! - behind[i - 1]!, `second ${i}`).toBeLessThanOrEqual(2 * HALF_MILE_SPEED * 1000 + 1e-6);
    }
  });
  it('closes the gap evenly, as before, for a bus with no pace', () => {
    const first = startDrive(heading(0, AT), AT), now = AT + 30_000;
    const second = startDrive(heading(200, now, 0), now, { spot: driveSpot(first, now), drive: first });
    expect(second.ease).toBeUndefined();
    expect(second.gapM).toBeGreaterThan(0);
  });
  it('rolls back only when it has stood for two minutes, so it has no pace', () => {
    const first = startDrive(heading(0, AT), AT), now = AT + 30_000, spot = driveSpot(first, now);
    const second = startDrive(heading(200, now, 0), now, { spot, drive: first });
    expect(along(driveSpot(second, now))).toBeCloseTo(along(spot), 3);
    expect(along(driveSpot(second, now + 90_000))).toBeCloseTo(200, 3);
  });
  it('counts a gap past the end of the road from the end', () => {
    const first = startDrive(heading(3900, AT), AT), now = AT + 30_000;
    expect(startDrive(heading(3950, now, 0), now, { spot: driveSpot(first, now), drive: first }).gapM).toBeCloseTo(50, 6);
  });
  it('is drawn at once at a report too far away to have been driven', () => {
    const drive = startDrive(heading(3500, AT), AT, { spot: { lat: 40.8, lon: -74 } });
    expect(along(driveSpot(drive, AT))).toBeCloseTo(3500 + HALF_MILE_SPEED * PLACE_AGE_MS, 3);
  });
  it('glides across to its road when it was drawn off it', () => {
    const spot = { lat: 40.8, lon: -74.001 }, drive = startDrive(heading(0, AT), AT, { spot });
    expect(driveSpot(drive, AT).lon).toBeCloseTo(spot.lon, 8);
    expect(driveSpot(drive, AT + 90_000).lon).toBeCloseTo(-74, 8);
  });
});

describe('what the reports say', () => {
  const sample = (meters: number, s: number) => ({ meters, observedAt: AT + s * 1000 });
  it('measures the speed from two reports, in meters left to the last stop', () => {
    expect(roadHeading(ROAD, 4000, [sample(3000, 0), sample(2700, 30)])).toEqual({ line: ROAD, meters: 1300, metersPerMs: 0.01, at: AT + 30_000, placeAge: PLACE_AGE_MS });
  });
  it('stands still until a second report gives a speed, and for a speed no bus reaches', () => {
    expect(roadHeading(ROAD, 4000, [sample(3000, 0)])?.metersPerMs).toBe(0);
    expect(roadHeading(ROAD, 4000, [sample(3900, 0), sample(100, 30)])?.metersPerMs).toBe(0);
    expect(roadHeading(ROAD, 4000, [])).toBeUndefined();
  });
  it('averages the last two minutes, so a red light slows it and does not stop it', () => {
    // 600 m in 90 seconds, then the same place again: 600 m in 120 seconds.
    const list = [sample(3000, 0), sample(2700, 30), sample(2400, 60), sample(2400, 90), sample(2400, 120)];
    expect(roadHeading(ROAD, 4000, list)?.metersPerMs).toBeCloseTo(0.005, 9);
    // An older report no longer counts.
    expect(roadHeading(ROAD, 4000, [...list, sample(2400, 150), sample(2400, 180)])?.metersPerMs).toBe(0);
  });
  it('moves at the timetable\'s pace, a little slower, until a second report comes', () => {
    const stops = [{ meters: 0, at: AT }, { meters: 1500, at: AT + 100_000 }, { meters: 4000, at: AT + 500_000 }], one = [sample(3000, 0)];
    expect(roadHeading(ROAD, 4000, one, stops)?.metersPerMs).toBeCloseTo(0.7 * 4000 / 500_000, 9);
    // At its first stop it waits for the time to leave.
    expect(roadHeading(ROAD, 4000, [sample(3950, 0)], stops)?.metersPerMs).toBe(0);
    // Its own two reports win over the timetable.
    expect(roadHeading(ROAD, 4000, [...one, sample(2850, 30)], stops)?.metersPerMs).toBeCloseTo(0.005, 8);
  });
  it('waits where it is drawn when the bus has only just stopped, and eases back only once it has stood a minute and a half', () => {
    const stops = [{ meters: 0, at: AT }, { meters: 1500, at: AT + 100_000 }, { meters: 4000, at: AT + 500_000 }];
    const first = startDrive(roadHeading(ROAD, 4000, [sample(3000, 0)], stops)!, AT), seen = AT + 30_000, drawn = driveSpot(first, seen);
    expect(along(drawn)).toBeGreaterThan(1100);
    // The second report has it at the same place: maybe a red light.
    const light = roadHeading(ROAD, 4000, [sample(3000, 0), sample(3000, 30)], stops)!;
    expect(light).toMatchObject({ metersPerMs: 0, briefly: true });
    const waiting = startDrive(light, seen, { spot: drawn, drive: first });
    for (const ms of [0, 20_000, 60_000]) expect(along(driveSpot(waiting, seen + ms))).toBeCloseTo(along(drawn), 6);
    // It moves on: the bus goes on from where it waited, never back.
    const on = startDrive(roadHeading(ROAD, 4000, [sample(3000, 0), sample(3000, 30), sample(2900, 60)], stops)!, AT + 60_000, { spot: driveSpot(waiting, AT + 60_000), drive: waiting });
    let last = along(drawn);
    for (let ms = 0; ms <= 60_000; ms += 5_000) { const next = along(driveSpot(on, AT + 60_000 + ms)); expect(next).toBeGreaterThanOrEqual(last - 1e-6); last = next; }
    expect(last).toBeGreaterThan(along(drawn) + 30);
    // Still there a minute and a half later: it has really stopped, and the drawn bus eases back to it.
    const stood = roadHeading(ROAD, 4000, [sample(3000, 0), sample(3000, 30), sample(3000, 60), sample(3000, 90)], stops)!;
    expect(stood.briefly).toBeUndefined();
    const back = startDrive(stood, AT + 90_000, { spot: drawn, drive: waiting });
    expect(along(driveSpot(back, AT + 135_000))).toBeCloseTo((along(drawn) + 1000) / 2, 3);
    expect(along(driveSpot(back, AT + 180_000))).toBeCloseTo(1000, 3);
  });
  it('goes straight on without a road, and nowhere from one report or none', () => {
    const a = { lat: 40.8, lon: -74, observedAt: AT }, b = { lat: 40.803, lon: -74, observedAt: AT + 30_000 };
    const h = straightHeading([a, b])!;
    expect(driveSpot(startDrive(h, b.observedAt), b.observedAt)).toMatchObject({ lat: expect.closeTo(40.803 + 0.0001 * PLACE_AGE_MS / 1000, 6), lon: -74 });
    expect(driveSpot(startDrive(h, b.observedAt), b.observedAt + 10_000).lat).toBeCloseTo(40.803 + 0.0001 * onwardMs(10_000) / 1000, 6);
    expect(straightHeading([a])).toBeUndefined();
    expect(straightHeading([])).toBeUndefined();
    expect(straightHeading([a, { ...b, lat: 41.2 }])).toBeUndefined();
  });
});
