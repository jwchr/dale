import { expect, it } from 'vitest';
import type { FleetPacket, FleetVehicle } from '../../src/domain/fleet';
import { coastMs } from '../../src/domain/deadReckon';
import { fleetFreshness, fleetMotion, startFleetMotion } from '../../src/domain/fleetMotion';

const AT = Date.parse('2026-12-22T23:58:00Z');
const FIRST: FleetVehicle = { key: 'mock-a', kind: 'bus', route: '165', lat: 40.9, lon: -74.07, at: AT };
const SECOND: FleetVehicle = { ...FIRST, lat: 40.902, lon: -74.066, at: AT + 20_000 };
const THIRD: FleetVehicle = { ...FIRST, lat: 40.9, lon: -74.06, at: AT + 40_000 };
const packet = (vehicles: FleetVehicle[], sourceAt = Math.max(AT, ...vehicles.map(vehicle => vehicle.at))): FleetPacket =>
  ({ v: 1, source: 'NJ Transit', sourceAt, receivedAt: sourceAt, vehicles });
const previous = packet([FIRST]), newest = packet([SECOND]);

/** How far on from SECOND after `ms`, in reports' worth of its 20-second step. */
const on = (ms: number) => coastMs(ms) / 20_000;
const north = (lat: number, at: number): FleetVehicle => ({ ...FIRST, lat, at });

it('starts from the position already drawn, including when it is an estimate, and works the new report in', () => {
  const current = startFleetMotion(previous, newest, SECOND.at);
  const drawn = fleetMotion(current, THIRD.at - 50);
  expect(drawn[0]!.lon).not.toBe(SECOND.lon);
  const next = startFleetMotion(newest, packet([THIRD]), THIRD.at, current, drawn);
  const [start] = fleetMotion(next, THIRD.at);
  expect(start!.lat).toBeCloseTo(drawn[0]!.lat, 10);
  expect(start!.lon).toBeCloseTo(drawn[0]!.lon, 10);
  // Once worked in, it is where the new report's own speed puts it, with nothing left of the old place.
  const [later] = fleetMotion(next, THIRD.at + 20_000);
  expect(later!.lat).toBeCloseTo(THIRD.lat - 0.002 * on(20_000), 8);
  expect(later!.lon).toBeCloseTo(THIRD.lon + 0.006 * on(20_000), 8);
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
  const one = startFleetMotion(packet([fixes[0]!]), packet([fixes[1]!]), fixes[1]!.at), now = fixes[2]!.at, [drawn] = fleetMotion(one, now);
  const two = startFleetMotion(packet([fixes[1]!], now), packet([fixes[2]!], now), now, one, [drawn!]);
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

it('holds a bus where it is drawn once a newer report repeats its place', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  const again: FleetVehicle = { ...SECOND, at: SECOND.at + 30_000 };
  const held = startFleetMotion(newest, packet([again]), again.at, motion, fleetMotion(motion, again.at));
  const [at] = fleetMotion(held, again.at), [later] = fleetMotion(held, again.at + 40_000);
  expect(at!.lat).toBeCloseTo(SECOND.lat + 0.002 * on(30_000), 8);
  expect(later).toEqual(at);
});

it('holds it there even while the last report was still being worked in, then eases back to the reported place', () => {
  // Drawn well ahead of the report, so there is a gap to close when the same place comes again 5 seconds later.
  const ahead = north(40.909, AT + 30_000), at = AT + 30_000, fix = north(40.903, at);
  const motion = startFleetMotion(packet([north(40.9, AT)], at), packet([fix], at), at, undefined, [ahead]);
  const now = at + 5_000, [drawn] = fleetMotion(motion, now), again = { ...fix, at: now };
  const held = startFleetMotion(packet([fix], now), packet([again], now), now, motion, [drawn!]);
  for (const s of [0, 5, 20, 60, 114]) expect(fleetMotion(held, now + s * 1000)[0]!.lat).toBeCloseTo(drawn!.lat, 8);
  const parked = startFleetMotion(packet([again], now), packet([{ ...fix, at: at + 110_000 }], at + 110_000), at + 110_000, held);
  expect(fleetMotion(parked, at + 123_000)[0]!.lat).toBeCloseTo(fix.lat, 8);
});

it('continues along the measured heading, at nearly the measured speed', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  const [vehicle] = fleetMotion(motion, SECOND.at + 10_000);
  expect(vehicle!.lat).toBeCloseTo(SECOND.lat + 0.002 * on(10_000), 8);
  expect(vehicle!.lon).toBeCloseTo(SECOND.lon + 0.004 * on(10_000), 8);
  expect(on(10_000)).toBeGreaterThan(0.45);
  expect(on(10_000)).toBeLessThan(0.5);
});

it('never goes further than a minute at its measured speed', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  let last = SECOND.lat;
  for (const s of [30, 60, 90, 120]) {
    const { lat } = fleetMotion(motion, SECOND.at + s * 1000)[0]!;
    expect(lat).toBeGreaterThan(last);
    expect(lat).toBeLessThan(SECOND.lat + 0.006);
    last = lat;
  }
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

it('lets a train move at 100 mph but holds it past 130 mph', () => {
  const v2 = (vehicles: unknown[], at: number) => ({ v: 2, receivedAt: at, sources: { train: { source: 'NJ Transit rail GTFS-RT', sourceAt: at } }, vehicles });
  const start = { key: 'mock-t', kind: 'train', route: 'NEC', lat: 40.9, lon: -74.07, at: AT };
  for (const [step, moves] of [[0.008, true], [0.013, false]] as const) {
    const next = { ...start, lat: start.lat + step, at: AT + 20_000 };
    const motion = startFleetMotion(v2([start], AT), v2([next], next.at), next.at, undefined, [start as never]);
    expect(fleetMotion(motion, next.at + 25_000)[0]!.lat > next.lat).toBe(moves);
  }
  // The same 100 mph step is still a bad report for a bus.
  const bus = { ...SECOND, lat: FIRST.lat + 0.008, lon: FIRST.lon };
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
  const first = startFleetMotion(undefined, packet([FIRST]), FIRST.at);
  const waiting = startFleetMotion(packet([FIRST]), packet([held]), held.at, first, fleetMotion(first, held.at));
  expect(fleetMotion(waiting, held.at + 10_000)).toEqual([held]);
  const going = startFleetMotion(packet([held]), packet([moved]), moved.at, waiting);
  // 0.004 degrees in 40 seconds, not the double speed a 20-second gap would give.
  expect(fleetMotion(going, moved.at + 10_000)[0]!.lat).toBeCloseTo(40.904 + 0.0001 * coastMs(10_000) / 1000, 8);
});

it('gives a repeated position no new window', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  const again: FleetVehicle = { ...SECOND, at: SECOND.at + 50_000 };
  const next = startFleetMotion(newest, packet([again]), again.at, motion);
  const end = fleetMotion(motion, again.at)[0]!;
  expect(fleetMotion(next, again.at + 40_000)[0]).toMatchObject({ lat: end.lat, lon: end.lon });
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
  expect(fleetMotion(glided, now + 20_000)).toEqual([old]);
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

it.each([['train', 70_000], ['bus', 119_000]] as const)('closes every gap of a %s before its estimate ends, and a late repeat never brings one back', (kind, ends) => {
  const v2 = (vehicles: unknown[], at: number) => ({ v: 2, receivedAt: at, sources: { [kind]: { source: 'NJ Transit', sourceAt: at } }, vehicles });
  const start = { key: 'mock-v', kind, route: kind === 'train' ? 'NEC' : '165', lat: 40.8, lon: -74, at: AT };
  // 20 meters a second north; the report comes in up to 45 seconds old, with the vehicle drawn up to 900 meters ahead.
  const next = { ...start, lat: start.lat + 1200 / 111_320, at: AT + 60_000 };
  for (const age of [0, 20_000, 45_000]) for (const ahead of [150, 600, 900]) {
    const now = next.at + age, plain = startFleetMotion(v2([start], AT), v2([next], next.at), now);
    const drawn = { ...next, at: now - 1000, lat: fleetMotion(plain, now)[0]!.lat + ahead / 111_320 };
    const motion = startFleetMotion(v2([start], AT), v2([next], next.at), now, undefined, [drawn]);
    expect(fleetMotion(motion, now)[0]!.lat).toBeCloseTo(drawn.lat, 9);
    expect(fleetMotion(motion, next.at + ends)[0]!.lat).toBeCloseTo(fleetMotion(plain, next.at + ends)[0]!.lat, 9);
    for (const late of [121_000, 125_000]) {
      const repeat = { ...next, at: next.at + late }, again = startFleetMotion(v2([next], next.at), v2([repeat], repeat.at), repeat.at, motion, fleetMotion(motion, repeat.at));
      expect(fleetMotion(again, next.at + 126_000)).toEqual([repeat]);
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
