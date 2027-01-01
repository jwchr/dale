import { expect, it } from 'vitest';
import { readFleet2, type FleetPacket, type FleetVehicle } from '../../src/domain/fleet';
import { onwardMs, type Line, type Spot } from '../../src/domain/deadReckon';
import { distanceM } from '../../src/domain/direction';
import type { MapRoads } from '../../src/domain/mapRoads';
import { fleetBearing, fleetFreshness, fleetMotion, startFleetMotion, type FleetMotion } from '../../src/domain/fleetMotion';

const AT = Date.parse('2026-12-22T23:58:00Z');
const FIRST: FleetVehicle = { key: 'mock-a', kind: 'bus', route: '165', lat: 40.9, lon: -74.07, at: AT };
const SECOND: FleetVehicle = { ...FIRST, lat: 40.902, lon: -74.066, at: AT + 20_000 };
const THIRD: FleetVehicle = { ...FIRST, lat: 40.9, lon: -74.06, at: AT + 40_000 };
const packet = (vehicles: FleetVehicle[], sourceAt = Math.max(AT, ...vehicles.map(vehicle => vehicle.at))): FleetPacket =>
  ({ v: 1, source: 'NJ Transit', sourceAt, receivedAt: sourceAt, vehicles });
const previous = packet([FIRST]), newest = packet([SECOND]);

const north = (lat: number, at: number): FleetVehicle => ({ ...FIRST, lat, at });
/** A made-up road of route 165, straight through two places and far on: a bus reported along it has its road. Most buses in the state
 *  have none here, and are drawn along their own reports instead, half a minute back. */
const roadThrough = (a: Spot, b: Spot): MapRoads => {
  const from = { lat: a.lat - 20 * (b.lat - a.lat), lon: a.lon - 20 * (b.lon - a.lon) }, to = { lat: a.lat + 400 * (b.lat - a.lat), lon: a.lon + 400 * (b.lon - a.lon) };
  return new Map([['165', [[[from.lat, from.lon, 0], [to.lat, to.lon, distanceM(from, to)]] satisfies Line]]]);
};
const NORTH = roadThrough(FIRST, north(40.901, AT)), DIAGONAL = roadThrough(FIRST, SECOND);

it('starts from the position already drawn, including when it is an estimate, and works the new report in', () => {
  const current = startFleetMotion(previous, newest, SECOND.at);
  const drawn = fleetMotion(current, THIRD.at - 50);
  expect(drawn[0]!.lon).not.toBe(SECOND.lon);
  const next = startFleetMotion(newest, packet([THIRD]), THIRD.at, current, drawn);
  const [start] = fleetMotion(next, THIRD.at);
  expect(start!.lat).toBeCloseTo(drawn[0]!.lat, 10);
  expect(start!.lon).toBeCloseTo(drawn[0]!.lon, 10);
  // Once worked in, it is where the new report's own speed puts it, with under half a meter left of the old place.
  const [later] = fleetMotion(next, THIRD.at + 75_000), [plain] = fleetMotion(startFleetMotion(newest, packet([THIRD]), THIRD.at, current), THIRD.at + 75_000);
  expect(later!.lat).toBeCloseTo(plain!.lat, 5);
  expect(later!.lon).toBeCloseTo(plain!.lon, 5);
});

it('never hops a moving bus back to its reported place when a report comes in (Jeff, Dec 28, 2026)', () => {
  // A bus going steadily north, each report arriving 12 seconds after it was measured, and the last one short of the estimate.
  const fixes = [40.9, 40.903, 40.906, 40.9085].map((lat, i) => north(lat, AT + i * 30_000));
  let motion = startFleetMotion(undefined, packet([fixes[0]!]), fixes[0]!.at + 12_000), last = 0, prior = fixes[0]!, most = 0;
  for (const fix of fixes.slice(1)) {
    const now = fix.at + 12_000;
    motion = startFleetMotion(packet([prior], now), packet([fix], now), now, motion, fleetMotion(motion, now));
    prior = fix;
    for (let ms = 0; ms < 30_000; ms += 250) {
      const { lat } = fleetMotion(motion, now + ms)[0]!;
      expect(lat).toBeGreaterThanOrEqual(last);
      if (last) most = Math.max(most, lat - last);
      last = lat;
    }
  }
  // And it never leaps: a quarter second is at most about three times its 0.0001-degree-a-second pace.
  expect(most).toBeLessThan(0.0001);
});

it('slows a bus drawn ahead of a new report instead of backing it up, on slow streets too', () => {
  // About 13 mph, then a report 45 meters short of where it is drawn.
  const step = 0.0016, fixes = [40.9, 40.9 + step, 40.9 + step * 1.45].map((lat, i) => north(lat, AT + i * 30_000));
  const one = startFleetMotion(packet([fixes[0]!]), packet([fixes[1]!]), fixes[1]!.at, undefined, [], NORTH), now = fixes[2]!.at, [drawn] = fleetMotion(one, now);
  const two = startFleetMotion(packet([fixes[1]!], now), packet([fixes[2]!], now), now, one, [drawn!], NORTH);
  expect(drawn!.lat).toBeGreaterThan(fixes[2]!.lat + 0.0003);
  let last = drawn!.lat;
  for (let ms = 250; ms <= 30_000; ms += 250) {
    const { lat } = fleetMotion(two, now + ms)[0]!;
    expect(lat).toBeGreaterThanOrEqual(last - 1e-12);
    last = lat;
  }
});

it('pays no heed to a report older than the one it shows', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at), now = SECOND.at + 10_000;
  const late = startFleetMotion(newest, packet([FIRST], now), now, motion, fleetMotion(motion, now));
  expect(fleetMotion(late, now + 5_000)).toEqual(fleetMotion(motion, now + 5_000));
});

it('goes on more slowly when a newer report repeats the same place, and stands after two minutes there (Jeff, Dec 28, 2026)', () => {
  let motion = startFleetMotion(previous, newest, SECOND.at, undefined, [], DIAGONAL), at = SECOND.at, last = fleetMotion(motion, at)[0]!.lat, prior = SECOND;
  const mostly = 0.002 / 20_000 * 250;
  for (const wait of [30_000, 30_000, 30_000, 30_000, 30_000]) {
    for (let ms = 250; ms <= wait; ms += 250) {
      const { lat } = fleetMotion(motion, at + ms)[0]!;
      if (at + ms < SECOND.at + 60_000) expect(lat).toBeGreaterThan(last);
      expect(Math.abs(lat - last)).toBeLessThan(mostly * 1.6);
      last = lat;
    }
    at += wait;
    const again: FleetVehicle = { ...SECOND, at };
    motion = startFleetMotion(packet([prior]), packet([again]), at, motion, fleetMotion(motion, at), DIAGONAL);
    prior = again;
  }
  // Two and a half minutes at one place: it stands there.
  expect(fleetMotion(motion, at + 100_000)[0]).toMatchObject({ lat: expect.closeTo(SECOND.lat, 6), lon: expect.closeTo(SECOND.lon, 6) });
});

it('continues along its road, at the measured speed', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at, undefined, [], DIAGONAL);
  const [vehicle] = fleetMotion(motion, SECOND.at + 10_000);
  // Ten seconds since the report, and the 20 its place was old already.
  expect(vehicle!.lat).toBeCloseTo(SECOND.lat + 0.002 * 1.5, 8);
  expect(vehicle!.lon).toBeCloseTo(SECOND.lon + 0.004 * 1.5, 8);
});

it('draws a bus with no road of its own along its reports, where its report\'s time had it half a minute ago (Jeff, Jan 1, 2027)', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at), lat = (s: number) => fleetMotion(motion, SECOND.at + s * 1000)[0]!.lat;
  // Ten seconds after its report it is 20 seconds short of that place, on the way it came: at its report before.
  expect(lat(10)).toBeCloseTo(FIRST.lat, 8);
  expect(lat(20)).toBeCloseTo(FIRST.lat + 0.001, 8);
  expect(lat(30)).toBeCloseTo(SECOND.lat, 8);
  // With its next report late it goes straight on, the way it was heading.
  expect(lat(50)).toBeCloseTo(SECOND.lat + 0.002, 8);
  expect(fleetMotion(motion, SECOND.at + 50_000)[0]!.lon).toBeCloseTo(SECOND.lon + 0.004, 8);
});

it('rolls to a stop by the time its report is two minutes old', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at, undefined, [], DIAGONAL);
  let last = SECOND.lat;
  for (const s of [30, 60, 90, 120]) {
    const { lat } = fleetMotion(motion, SECOND.at + s * 1000)[0]!;
    expect(lat).toBeGreaterThan(last);
    last = lat;
  }
  expect(last).toBeCloseTo(SECOND.lat + 0.0001 * 117.5, 8);
  expect(last - fleetMotion(motion, SECOND.at + 119_000)[0]!.lat).toBeLessThan(0.0001 * 0.05);
});

it('drops each dot once its report is more than two minutes old', () => {
  const other = { ...SECOND, key: 'mock-b', at: SECOND.at + 1000 };
  const newest = packet([SECOND, other]);
  const motion = startFleetMotion(previous, newest, other.at);
  expect(fleetMotion(motion, SECOND.at + 120_000).map(vehicle => vehicle.key)).toEqual(['mock-a', 'mock-b']);
  expect(fleetMotion(motion, SECOND.at + 120_001)).toEqual([other]);
});

it('immediately drops a missing key and does not reuse motion for a new key on the same route', () => {
  const replacement = { ...THIRD, key: 'mock-b' };
  const current = startFleetMotion(previous, newest, SECOND.at);
  const next = startFleetMotion(newest, packet([replacement]), THIRD.at, current, fleetMotion(current, THIRD.at));
  expect(fleetMotion(next, THIRD.at)).toEqual([replacement]);
  expect(fleetMotion(next, THIRD.at + 10_000)).toEqual([replacement]);
});

it('holds the newest measured place when speed exceeds 80 mph', () => {
  const fast = { ...SECOND, lat: FIRST.lat + 0.013 };
  const motion = startFleetMotion(previous, packet([fast]), fast.at, undefined, [FIRST]);
  expect(fleetMotion(motion, fast.at)).toEqual([fast]);
  expect(fleetMotion(motion, fast.at + 10_000)).toEqual([fast]);
});

it('keeps a highway bus on its way when NJ Transit\'s times are off by seconds (Jeff, Jan 1, 2027)', () => {
  // 66 mph all along, but each batch's time is up to 5 seconds off: between some reports it seems to do over 90.
  const slips = [0, 4, -2, 3, -5, 2, 5, -4, 0, 3, -3], at = (i: number) => AT + i * 17_000 - slips[i]! * 1000, place = (i: number) => north(40.8 + i * 17 * 29.5 / 111_320, at(i));
  const speeds = slips.slice(1).map((_, i) => 17 * 29.5 / ((at(i + 1) - at(i)) / 1000) * 2.237);
  expect(Math.max(...speeds)).toBeGreaterThan(90);
  let motion = startFleetMotion(packet([place(0)]), packet([place(1)]), at(1) + 20_000), drawn = fleetMotion(motion, at(1) + 20_000), last = drawn[0]!.lat;
  for (let i = 2; i < slips.length; i++) {
    for (let now = at(i - 1) + 21_000; now <= at(i) + 20_000; now += 1000) {
      drawn = fleetMotion(motion, now);
      const step = (drawn[0]!.lat - last) * 111_320;
      // Forward every second, and never much over twice its speed.
      expect(step).toBeGreaterThan(0);
      expect(step).toBeLessThan(80);
      last = drawn[0]!.lat;
    }
    motion = startFleetMotion(packet([place(i - 1)]), packet([place(i)]), at(i) + 20_000, motion, drawn);
    expect(fleetBearing(motion.get('mock-a'), at(i) + 20_000)).toBeCloseTo(0, 5);
    expect(motion.get('mock-a')!.metersPerMs! * 2237).toBeLessThanOrEqual(80.1);
  }
});

it('never has a bus drive over 80 mph, not even when the same place is reported again seconds later', () => {
  const first = north(40.8, AT), second = north(40.8 + 500 / 111_320, AT + 10_000), same = { ...second, at: AT + 12_000 };
  const moving = startFleetMotion(packet([first]), packet([second]), second.at), again = startFleetMotion(packet([second]), packet([same]), same.at, moving);
  for (const motion of [moving, again]) {
    expect(motion.get('mock-a')!.metersPerMs! * 2237).toBeGreaterThan(70);
    expect(motion.get('mock-a')!.metersPerMs! * 2237).toBeLessThanOrEqual(80.1);
  }
});

it('catches up along its road, without a leap, when a highway bus was first drawn a mile behind', () => {
  const first = north(40.8, AT), second = north(40.8 + 560 / 111_320, AT + 17_000), now = second.at + 45_000;
  const waiting = startFleetMotion(undefined, packet([first]), now - 1000), drawn = fleetMotion(waiting, now - 1000);
  expect(drawn).toEqual([first]);
  const road = roadThrough(first, second), motion = startFleetMotion(packet([first]), packet([second]), now, waiting, drawn, road), plain = startFleetMotion(packet([first]), packet([second]), now, undefined, [], road);
  expect((fleetMotion(plain, now)[0]!.lat - first.lat) * 111_320).toBeGreaterThan(1609);
  expect((fleetMotion(motion, now)[0]!.lat - first.lat) * 111_320).toBeLessThan(1);
  expect((fleetMotion(motion, now + 1000)[0]!.lat - first.lat) * 111_320).toBeLessThan(80);
});

it('lets a train move at 100 mph but holds it past 130 mph', () => {
  const v2 = (vehicles: unknown[], at: number) => ({ v: 2, receivedAt: at, sources: { train: { source: 'NJ Transit rail GTFS-RT', sourceAt: at } }, vehicles });
  const start = { key: 'mock-t', kind: 'train', route: 'NEC', lat: 40.9, lon: -74.07, at: AT };
  for (const [step, moves] of [[0.008, true], [0.013, false]] as const) {
    const next = { ...start, lat: start.lat + step, at: AT + 20_000 };
    const motion = startFleetMotion(v2([start], AT), v2([next], next.at), next.at, undefined, [start as never]);
    expect(fleetMotion(motion, next.at + 25_000)[0]!.lat > next.lat).toBe(moves);
  }
  // A step a train may make is still a bad report for a bus, even with its time some seconds off.
  const bus = { ...SECOND, lat: FIRST.lat + 0.0105, lon: FIRST.lon };
  expect(fleetMotion(startFleetMotion(previous, packet([bus]), bus.at, undefined, [FIRST]), bus.at + 10_000)).toEqual([bus]);
});

it('keeps a train up to five minutes after its report, at its reported place once the report is over two minutes old (D118)', () => {
  const v2 = (vehicles: unknown[], at: number) => ({ v: 2, receivedAt: at, sources: { train: { source: 'NJ Transit rail GTFS-RT', sourceAt: at } }, vehicles });
  const start = { key: 'mock-t', kind: 'train', route: 'NEC', lat: 40.9, lon: -74.07, at: AT };
  const next = { ...start, lat: start.lat + 0.004, at: AT + 20_000 };
  const motion = startFleetMotion(v2([start], AT), v2([next], next.at), next.at, undefined, [start as never]);
  const held = fleetMotion(motion, next.at + 120_000);
  expect(held[0]!.lat).toBeGreaterThan(next.lat);
  // Its estimate stops a minute after the report; it does not creep on until the two minutes are up.
  expect(fleetMotion(motion, next.at + 60_000)[0]!.lat).toBe(held[0]!.lat);
  expect(fleetMotion(motion, next.at + 50_000)[0]!.lat).toBeLessThan(held[0]!.lat);
  // Past two minutes the train is still shown, but where NJ Transit reported it: it eases back from the estimate in two seconds.
  const easing = fleetMotion(motion, next.at + 121_000)[0]!.lat;
  expect(easing).toBeLessThan(held[0]!.lat);
  expect(easing).toBeGreaterThan(next.lat);
  expect(fleetMotion(motion, next.at + 122_000)).toEqual([next]);
  expect(fleetMotion(motion, next.at + 300_000)).toEqual([next]);
  expect(fleetMotion(motion, next.at + 300_001)).toEqual([]);
  // A train first seen with a report already three minutes old is drawn where it was reported.
  const old = { ...start, key: 'mock-old', at: AT - 180_000 };
  expect(fleetMotion(startFleetMotion(undefined, v2([old], AT), AT), AT + 30_000)).toEqual([old]);
});

it('holds the newest measured place when fixes are more than three minutes apart', () => {
  const late = { ...SECOND, at: AT + 180_001 };
  const motion = startFleetMotion(previous, packet([late]), late.at);
  expect(fleetMotion(motion, late.at + 20_000)).toEqual([late]);
});

it('returns no dots for empty, absent or unreadable packets', () => {
  const current = startFleetMotion(previous, newest, SECOND.at);
  for (const answer of [packet([]), undefined, { ...newest, v: 2 }]) {
    const motion = startFleetMotion(newest, answer, SECOND.at, current, [SECOND]);
    expect(fleetMotion(motion, SECOND.at)).toEqual([]);
  }
});

it('only shows measured places with reduced motion, during glide and after', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at, undefined, [FIRST]);
  expect(fleetMotion(motion, SECOND.at + 1000, true)).toEqual([SECOND]);
  expect(fleetMotion(motion, SECOND.at + 20_000, true)).toEqual([SECOND]);
  expect(fleetMotion(motion, SECOND.at + 120_001, true)).toEqual([]);
});

it('does not restart or lose velocity when a poll repeats the same fix', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at, undefined, [FIRST]);
  const repeat = { ...newest, receivedAt: SECOND.at + 1000 };
  const at = repeat.receivedAt;
  const next = startFleetMotion(newest, repeat, at, motion, fleetMotion(motion, at));
  expect(fleetMotion(next, at)).toEqual(fleetMotion(motion, at));
  expect(fleetMotion(next, at + 20_000)).toEqual(fleetMotion(motion, at + 20_000));
});

it('measures speed from when a position was first seen, not from the answer that repeated it', () => {
  const held: FleetVehicle = { ...FIRST, at: AT + 20_000 };
  const moved: FleetVehicle = { ...FIRST, lat: 40.904, at: AT + 40_000 };
  const first = startFleetMotion(undefined, packet([FIRST]), FIRST.at, undefined, [], NORTH);
  const waiting = startFleetMotion(packet([FIRST]), packet([held]), held.at, first, fleetMotion(first, held.at), NORTH);
  expect(fleetMotion(waiting, held.at + 10_000)).toEqual([held]);
  const going = startFleetMotion(packet([held]), packet([moved]), moved.at, waiting, [], NORTH);
  // 0.004 degrees in 40 seconds, not the double speed a 20-second gap would give.
  expect(fleetMotion(going, moved.at + 10_000)[0]!.lat).toBeCloseTo(40.904 + 0.0001 * onwardMs(10_000) / 1000, 8);
});

it('draws a report that arrives already minutes old where it was reported, never ahead of it (D118)', () => {
  const now = AT + 240_000;
  const train = { ...FIRST, key: 'mock-train', kind: 'train' as const, route: 'PASC' };
  const older = { ...train, at: now - 240_000 }, old = { ...train, lat: 40.91, lon: -74.06, at: now - 180_000 };
  const sources = { train: { source: 'NJ Transit', sourceAt: now } };
  const first = { v: 2, receivedAt: now, sources, vehicles: [older] }, second = { v: 2, receivedAt: now, sources, vehicles: [old] };
  const motion = startFleetMotion(first, second, now);
  expect(fleetMotion(motion, now)).toEqual([old]);
  expect(fleetMotion(motion, now + 30_000)).toEqual([old]);
  // Already on the map: it still glides to the reported place, then stays there.
  const glided = startFleetMotion(first, second, now, startFleetMotion(undefined, first, now), [older]);
  const [mid] = fleetMotion(glided, now + 5000);
  expect(mid!.lat).toBeGreaterThan(older.lat);
  expect(mid!.lat).toBeLessThan(old.lat);
  expect(fleetMotion(glided, now + 45_000)).toEqual([old]);
  expect(fleetMotion(glided, now + 60_000)).toEqual([old]);
});

it('never brings an estimate back when the same place is repeated with a newer time', () => {
  const v2 = (vehicles: unknown[], at: number) => ({ v: 2, receivedAt: at, sources: { train: { source: 'NJ Transit', sourceAt: at } }, vehicles });
  const start = { key: 'mock-t', kind: 'train' as const, route: 'NEC', lat: 40.9, lon: -74.07, at: AT };
  const next = { ...start, lat: start.lat + 0.004, at: AT + 20_000 };
  const first = v2([start], AT), second = v2([next], next.at);
  const motion = startFleetMotion(first, second, next.at, undefined, [start]);
  const settled = next.at + 130_000;
  expect(fleetMotion(motion, settled)).toEqual([next]);
  // A stopped train keeps reporting the same place with a newer time.
  const repeat = { ...next, at: next.at + 100_000 };
  const repeated = startFleetMotion(second, v2([repeat], settled), settled, motion, [next]);
  expect(fleetMotion(repeated, settled)).toEqual([repeat]);
  expect(fleetMotion(repeated, settled + 30_000)).toEqual([repeat]);
});

it.each(['train', 'bus'] as const)('works in every gap of a %s without a leap, and a late repeat never brings one back', kind => {
  const v2 = (vehicles: unknown[], at: number) => ({ v: 2, receivedAt: at, sources: { [kind]: { source: 'NJ Transit', sourceAt: at } }, vehicles });
  const start = { key: 'mock-v', kind, route: kind === 'train' ? 'NEC' : '165', lat: 40.8, lon: -74, at: AT };
  // 20 meters a second north; the report comes in up to 45 seconds old, with the vehicle drawn up to 900 meters ahead.
  const next = { ...start, lat: start.lat + 1200 / 111_320, at: AT + 60_000 };
  for (const age of [0, 20_000, 45_000]) for (const ahead of [150, 600, 900]) {
    const now = next.at + age, plain = startFleetMotion(v2([start], AT), v2([next], next.at), now);
    const drawn = { ...next, at: now - 1000, lat: fleetMotion(plain, now)[0]!.lat + ahead / 111_320 };
    const motion = startFleetMotion(v2([start], AT), v2([next], next.at), now, undefined, [drawn]);
    const gap = (at: number) => (fleetMotion(motion, at)[0]!.lat - fleetMotion(plain, at)[0]!.lat) * 111_320;
    expect(gap(now)).toBeCloseTo(ahead, 3);
    let last = drawn.lat;
    for (let at = now + 1000; at <= next.at + 119_000; at += 1000) {
      expect(gap(at)).toBeLessThanOrEqual(gap(at - 1000) + 1e-6);
      const { lat } = fleetMotion(motion, at)[0]!;
      if (kind === 'bus') expect(lat).toBeGreaterThanOrEqual(last - 1e-12);
      last = lat;
    }
    // A train's gap is closed to the millimeter. A bus eases in, so a little is always left: under a quarter of its own length.
    if (kind === 'train') expect(gap(next.at + 119_000)).toBeCloseTo(0, 3); else if (ahead === 150) expect(gap(next.at + 119_000)).toBeLessThan(3);
    for (const late of [121_000, 125_000]) {
      const repeat = { ...next, at: next.at + late }, again = startFleetMotion(v2([next], next.at), v2([repeat], repeat.at), repeat.at, motion, fleetMotion(motion, repeat.at));
      expect(fleetMotion(again, repeat.at + 45_000)).toEqual([repeat]);
      expect(fleetMotion(again, repeat.at + 100_000)).toEqual([repeat]);
    }
  }
});

it('drops a kind once its own answer is over two minutes old, even while another kind is current (D118)', () => {
  const now = AT + 130_000;
  const bus = { ...FIRST, at: now - 20_000 };
  const train = { ...FIRST, key: 'mock-train', kind: 'train' as const, route: 'PASC', at: AT - 100_000 };
  const kept = { v: 2 as const, receivedAt: AT + 100_000, vehicles: [bus, train],
    sources: { bus: { source: 'NJ Transit', sourceAt: now - 10_000 }, train: { source: 'NJ Transit rail', sourceAt: AT } } };
  // The train answer is 110 seconds old: still shown, and the next change is that answer passing two minutes.
  expect(fleetFreshness(kept, AT + 110_000)).toEqual({ stale: [], expires: AT + 120_001 });
  expect(fleetFreshness(kept, AT + 120_000)?.stale).toEqual([]);
  // Past two minutes the train kind goes though its report is inside five minutes; the bus stays until its own limit.
  expect(fleetFreshness(kept, now)).toEqual({ stale: ['train'], expires: bus.at + 120_001 });
  // The whole answer goes once its newest source is over two minutes old.
  expect(fleetFreshness(kept, now - 10_000 + 120_001)).toBeUndefined();
  // A train-only answer with a four-minute-old report: one timer, at the answer's own five-minute mark.
  const only = { v: 2 as const, receivedAt: now, sources: { train: { source: 'NJ Transit rail', sourceAt: now } }, vehicles: [{ ...train, at: now - 240_000 }] };
  expect(fleetFreshness(only, now)).toEqual({ stale: [], expires: now - 240_000 + 300_001 });
});

it('drives every bus from the first second on a map that has just opened, as one open all along would (Jeff, Dec 29, 2026)', () => {
  const lats = [40.9, 40.902, 40.9035, 40.906], reports = lats.map((lat, i) => north(lat, AT + i * 30_000)), last = reports[3]!, now = last.at + 12_000;
  const answer = readFleet2({ v: 2, receivedAt: now, sources: { bus: { source: 'NJ Transit', sourceAt: now } },
    vehicles: [{ ...last, was: reports.slice(0, 3).map(r => [r.lat, r.lon, r.at]) }] });
  // On its road it is past its last report at once; with no road it is on the way there. Either way it moves from the first second.
  for (const roads of [NORTH, undefined]) {
    const opened = startFleetMotion(undefined, answer, now, undefined, [], roads);
    let watched = startFleetMotion(undefined, packet([reports[0]!]), reports[0]!.at, undefined, [], roads);
    for (const [i, report] of reports.slice(1).entries()) watched = startFleetMotion(packet([reports[i]!]), packet([report]), report.at, watched, [], roads);
    let before = roads ? last.lat : reports[2]!.lat;
    for (let ms = 0; ms <= 30_000; ms += 1000) {
      const [bus] = fleetMotion(opened, now + ms);
      expect(bus!.lat).toBeGreaterThan(before);
      expect(bus!.lat).toBeCloseTo(fleetMotion(watched, now + ms)[0]!.lat, 9);
      expect(bus).not.toHaveProperty('was');
      before = bus!.lat;
    }
    if (!roads) expect(fleetMotion(opened, now)[0]!.lat).toBeLessThan(last.lat);
  }
  // Without them it stands until its next report.
  expect(fleetMotion(startFleetMotion(undefined, packet([last], now), now), now + 20_000)[0]!.lat).toBe(last.lat);
});

it('opens a train past its one-minute window where it was reported, though it repeats its place (D118)', () => {
  const now = AT + 200_000, train = { ...FIRST, key: 'mock-train', kind: 'train' as const, route: 'PASC', lat: 40.91, at: now - 70_000 };
  const packet3 = (at: number) => readFleet2({ v: 2, receivedAt: now, sources: { train: { source: 'NJ Transit', sourceAt: now } },
    vehicles: [{ ...train, at, was: [[40.9, train.lon, AT + 50_000], [40.91, train.lon, AT + 80_000]] }] });
  const motion = startFleetMotion(undefined, packet3(now - 70_000), now);
  expect(fleetMotion(motion, now)).toEqual([train]);
  expect(fleetMotion(motion, now + 30_000)).toEqual([train]);
});

it('goes on from where it is drawn when the phone wakes, with the places it missed taken in', () => {
  const seen = [40.9, 40.902].map((lat, i) => north(lat, AT + i * 30_000)), missed = [40.904, 40.906, 40.908].map((lat, i) => north(lat, AT + (i + 2) * 30_000));
  const track = startFleetMotion(packet([seen[0]!]), packet([seen[1]!]), seen[1]!.at), drawn = fleetMotion(track, seen[1]!.at + 5_000), last = missed[2]!;
  const woken = startFleetMotion(undefined, readFleet2({ v: 2, receivedAt: last.at, sources: { bus: { source: 'NJ Transit', sourceAt: last.at } },
    vehicles: [{ ...last, was: [...seen, ...missed.slice(0, 2)].map(r => [r.lat, r.lon, r.at]).slice(-3) }] }), last.at, track, drawn);
  expect(woken.get('mock-a')!.metersPerMs! * 30_000).toBeCloseTo(222.4, 0);
  expect(fleetMotion(woken, last.at)[0]!.lat).toBeCloseTo(drawn[0]!.lat, 9);
});

/** Shows a bus its reports 30 seconds apart, as a phone gets them, and gives every second it was drawn: where, in meters north and
 *  east of its first report, and which way it faced. */
function watch(reports: readonly (readonly [north: number, east: number])[]) {
  const seconds: { t: number; north: number; east: number; faces?: number }[] = [], perLon = 111_320 * Math.cos(40.9 * Math.PI / 180);
  const fixes = reports.map(([north, east], i): FleetVehicle => ({ ...FIRST, lat: 40.9 + north / 111_320, lon: -74.07 + east / perLon, at: AT + i * 30_000 }));
  let motion: FleetMotion | undefined, prior: FleetVehicle | undefined;
  for (const [i, fix] of fixes.entries()) {
    motion = startFleetMotion(prior && packet([prior]), packet([fix]), fix.at, motion, motion ? fleetMotion(motion, fix.at) : []);
    prior = fix;
    for (let ms = 0; ms < 30_000; ms += 1000) {
      const [bus] = fleetMotion(motion, fix.at + ms);
      seconds.push({ t: i * 30 + ms / 1000, north: (bus!.lat - 40.9) * 111_320, east: (bus!.lon + 74.07) * perLon, faces: fleetBearing(motion.get('mock-a'), fix.at + ms) });
    }
  }
  return seconds;
}
/** How far each second's bearing is from `way`. From its second report on a bus always has one. */
const faces = (seconds: ReturnType<typeof watch>, way: number) => {
  expect(seconds.filter(s => s.t >= 30 && s.faces === undefined)).toEqual([]);
  return seconds.filter(s => s.faces !== undefined).map(s => Math.abs(((s.faces! - way + 540) % 360) - 180));
};

it.each([5, 20, 60, 200])('never turns a bus around for one report %i meters behind the last (Jeff, Dec 29, 2026)', slip => {
  const seconds = watch([[0, 0], [250, 0], [500, 0], [500 - slip, 0], [900, 0], [1150, 0]]);
  expect(Math.max(...faces(seconds, 0))).toBeLessThan(1);
  for (const [i, s] of seconds.entries()) if (i) expect(s.north).toBeGreaterThanOrEqual(seconds[i - 1]!.north - 1e-6);
});

it('turns a bus around that really did, at its second report back', () => {
  const seconds = watch([[0, 0], [250, 0], [500, 0], [400, 0], [150, 0], [-100, 0]]);
  expect(Math.max(...faces(seconds.filter(s => s.t < 120), 0))).toBeLessThan(1);
  expect(Math.max(...faces(seconds.filter(s => s.t >= 120), 180))).toBeLessThan(1);
  // Half a minute after its last report it is about there, and well past the one before.
  expect(seconds.at(-1)!.north).toBeLessThan(-50);
});

it('turns a bus around at once when its report is far back', () => {
  expect(Math.max(...faces(watch([[0, 0], [300, 0], [600, 0], [250, 0]]).slice(90), 180))).toBeLessThan(1);
});

it('turns a bus with a corner within seconds of its report, and has it on its new street soon after', () => {
  const seconds = watch([[0, 0], [250, 0], [500, 0], [500, 250], [500, 500]]), turned = seconds.filter(s => s.t >= 90);
  expect(Math.max(...faces(turned.filter(({ t }) => t >= 93), 90))).toBeLessThan(1);
  for (const s of turned.filter(({ t }) => t >= 105)) expect(Math.abs(s.north - 500)).toBeLessThan(1);
});

it('draws a bus on its road 20 seconds past the place in its report, and a light rail car right at it', () => {
  const pair = (kind: 'bus' | 'lightrail') => [{ ...FIRST, kind }, { ...FIRST, kind, lat: FIRST.lat + 0.002, at: AT + 20_000 }] as const;
  const drawn = (kind: 'bus' | 'lightrail', roads?: MapRoads, later = 0) => { const [a, b] = pair(kind); return fleetMotion(startFleetMotion(packet([a]), packet([b]), b.at, undefined, [], roads), b.at + later)[0]!.lat; };
  expect(drawn('bus', NORTH)).toBeCloseTo(FIRST.lat + 0.004, 6);
  expect(drawn('lightrail', NORTH)).toBeCloseTo(FIRST.lat + 0.002, 6);
  // With no road, either is where its report's own time had it half a minute ago.
  for (const kind of ['bus', 'lightrail'] as const) {
    expect(drawn(kind, undefined, 30_000)).toBeCloseTo(FIRST.lat + 0.002, 6);
    expect(drawn(kind, undefined, 40_000)).toBeCloseTo(FIRST.lat + 0.003, 6);
  }
});

it('keeps a bus on its way when it drives off after standing over three minutes, reporting all along (Jeff, Jan 1, 2027)', () => {
  // 300 m north in 30 seconds, then 15 reports at that place, one every 15 seconds, then 150 m on.
  const a = north(40.9, AT), b = north(40.9 + 300 / 111_320, AT + 30_000), stands = Array.from({ length: 15 }, (_, i) => ({ ...b, at: b.at + (i + 1) * 15_000 }));
  const off = north(b.lat + 150 / 111_320, stands.at(-1)!.at + 15_000);
  let motion = startFleetMotion(packet([a]), packet([b]), b.at), prior = b;
  for (const report of [...stands, off]) { motion = startFleetMotion(packet([prior]), packet([report]), report.at + 20_000, motion, fleetMotion(motion, report.at + 20_000)); prior = report; }
  // It still has its way and faces north; forgotten, it would stand at its report with no way until the next one.
  expect(motion.get('mock-a')!.way!.places.length).toBeGreaterThan(1);
  expect(fleetBearing(motion.get('mock-a'), off.at + 20_000)).toBeCloseTo(0, 5);
  const lat = (s: number) => fleetMotion(motion, off.at + s * 1000)[0]!.lat;
  expect(lat(60)).toBeGreaterThan(lat(25));
  // A bus not heard of for over three minutes is still taken up afresh.
  const silent = startFleetMotion(packet([b]), packet([{ ...off, at: b.at + 180_001 }]), b.at + 180_001, startFleetMotion(packet([a]), packet([b]), b.at));
  expect(silent.get('mock-a')!.way!.places).toHaveLength(1);
});

it('draws a bus at its report when it stood for minutes and is then reported over a mile away (Jeff, Jan 1, 2027)', () => {
  // NJ Transit sometimes has a bus stand at one place for minutes and then, one report later, a mile and a half off. It did not drive
  // that in 15 seconds: it is taken up afresh there, not drawn chasing its place across the map.
  const a = north(40.9, AT), b = north(40.9 + 300 / 111_320, AT + 30_000), stands = Array.from({ length: 15 }, (_, i) => ({ ...b, at: b.at + (i + 1) * 15_000 }));
  const far = north(b.lat + 2400 / 111_320, stands.at(-1)!.at + 15_000);
  let motion = startFleetMotion(packet([a]), packet([b]), b.at, undefined, [], NORTH), prior = b;
  for (const report of [...stands, far]) { motion = startFleetMotion(packet([prior]), packet([report]), report.at + 20_000, motion, fleetMotion(motion, report.at + 20_000), NORTH); prior = report; }
  expect(motion.get('mock-a')!.way!.places).toHaveLength(1);
  expect(fleetMotion(motion, far.at + 25_000)[0]!.lat).toBeCloseTo(far.lat, 9);
});

it('changes a bus\'s speed little by little when a report has it further on or a little back than it is drawn, and slows it at once when it is far back (Jeff, Jan 1, 2027)', () => {
  // 10 meters a second up its road. Its third report has it 150 m further on than that pace, 150 m short of it, or 30 m short.
  for (const off of [150, -150, -30]) {
    const fixes = [0, 300, 600 + off].map((m, i) => north(40.9 + m / 111_320, AT + i * 30_000));
    const one = startFleetMotion(packet([fixes[0]!]), packet([fixes[1]!]), fixes[1]!.at + 20_000, undefined, [], NORTH), now = fixes[2]!.at + 20_000;
    const two = startFleetMotion(packet([fixes[1]!], now), packet([fixes[2]!], now), now, one, fleetMotion(one, now), NORTH);
    const meters = (motion: FleetMotion, at: number) => (fleetMotion(motion, at)[0]!.lat - 40.9) * 111_320, pace = two.get('mock-a')!.metersPerMs! * 1000;
    const before = meters(one, now) - meters(one, now - 1000), after = meters(two, now + 1000) - meters(two, now);
    // The second after the report it drives nearly as it did the second before. Closed evenly over 15 seconds, its speed jumped by 10 m a second,
    // or dropped by 7.
    expect(before).toBeCloseTo(10, 6);
    if (off !== -150) expect(Math.abs(after - before)).toBeLessThan(3);
    // Drawn 250 m ahead of a bus going 7.5 m a second, over ten seconds of its driving: the real bus has stopped somewhere, so it slows at
    // once to a third of that pace, and does not stand (Jeff, Jan 1, 2027: "That sounds like it's worse").
    else { expect(after).toBeGreaterThan(pace * 0.35 - 1e-6); expect(after).toBeLessThan(pace * 0.45); }
    let most = 0, least = Infinity;
    for (let s = 1; s <= 50; s++) { const step = meters(two, now + s * 1000) - meters(two, now + (s - 1) * 1000); most = Math.max(most, step); least = Math.min(least, step); }
    // On the way in it never stands or backs up, and never does over twice its pace.
    expect(least).toBeGreaterThan(pace * 0.35 - 1e-6);
    expect(most).toBeLessThan(pace * 2 + 1e-6);
    // The gap to where the new report's own pace has it only shrinks. Behind, it has caught up in a minute; ahead, it is held back
    // gently, so most of the gap is gone by then.
    const plain = startFleetMotion(packet([fixes[1]!], now), packet([fixes[2]!], now), now, one, [], NORTH);
    const gap = (s: number) => Math.abs(meters(two, now + s * 1000) - meters(plain, now + s * 1000));
    expect(gap(0)).toBeCloseTo(off === -30 ? 50 : 250, 0);
    expect(gap(30)).toBeLessThan(gap(0));
    expect(gap(60)).toBeLessThan(off > 0 ? 5 : gap(0) * 0.4);
  }
});

it('keeps a bus with no road on the streets it reported, round a corner (Jeff, Jan 1, 2027)', () => {
  // North at 19 mph, then east. Guessed straight on, it was drawn 400 m up the street it had left, then slid across the block.
  const seconds = watch([[0, 0], [250, 0], [500, 0], [500, 250], [500, 500], [500, 750]]);
  for (const s of seconds) {
    expect(s.north).toBeLessThan(515);
    expect(Math.min(Math.abs(s.east), Math.abs(s.north - 500))).toBeLessThan(15);
  }
  // And it gets on: by its last report it is past the one before, going east.
  expect(seconds.at(-1)!.east).toBeGreaterThan(500);
});
