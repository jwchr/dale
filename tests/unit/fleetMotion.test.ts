import { expect, it } from 'vitest';
import type { FleetPacket, FleetVehicle } from '../../src/domain/fleet';
import { fleetFreshness, fleetMotion, startFleetMotion } from '../../src/domain/fleetMotion';

const AT = Date.parse('2026-12-22T23:58:00Z');
const FIRST: FleetVehicle = { key: 'mock-a', kind: 'bus', route: '165', lat: 40.9, lon: -74.07, at: AT };
const SECOND: FleetVehicle = { ...FIRST, lat: 40.902, lon: -74.066, at: AT + 20_000 };
const THIRD: FleetVehicle = { ...FIRST, lat: 40.9, lon: -74.06, at: AT + 40_000 };
const packet = (vehicles: FleetVehicle[], sourceAt = Math.max(AT, ...vehicles.map(vehicle => vehicle.at))): FleetPacket =>
  ({ v: 1, source: 'NJ Transit', sourceAt, receivedAt: sourceAt, vehicles });
const previous = packet([FIRST]), newest = packet([SECOND]);

it('starts a two-second glide at the position already drawn, including when it is an estimate', () => {
  const current = startFleetMotion(previous, newest, SECOND.at);
  const drawn = fleetMotion(current, THIRD.at - 50);
  expect(drawn[0]!.lon).not.toBe(SECOND.lon);
  const next = startFleetMotion(newest, packet([THIRD]), THIRD.at, current, drawn);
  const [start] = fleetMotion(next, THIRD.at);
  expect(start).toEqual({ ...THIRD, lat: drawn[0]!.lat, lon: drawn[0]!.lon });
  const [mid] = fleetMotion(next, THIRD.at + 1000);
  expect(mid!.lat).toBeCloseTo((drawn[0]!.lat + THIRD.lat) / 2, 8);
  expect(mid!.lon).toBeCloseTo((drawn[0]!.lon + THIRD.lon) / 2, 8);
  expect(fleetMotion(next, THIRD.at + 2000)).toEqual([THIRD]);
  expect(fleetMotion(next, THIRD.at + 4000)[0]!.lat).toBeCloseTo(40.8998, 8);
});

it('continues along the measured heading at the measured speed', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  const [vehicle] = fleetMotion(motion, SECOND.at + 10_000);
  expect(vehicle!.lat).toBeCloseTo(40.903, 8);
  expect(vehicle!.lon).toBeCloseTo(-74.064, 8);
});

it('holds the one-minute position until its report expires', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  const capped = fleetMotion(motion, SECOND.at + 60_000);
  expect(capped[0]!.lat).toBeCloseTo(40.908, 8);
  expect(capped[0]!.lon).toBeCloseTo(-74.054, 8);
  expect(fleetMotion(motion, SECOND.at + 90_000)).toEqual(capped);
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
    expect(fleetMotion(motion, next.at + 10_000)[0]!.lat > next.lat).toBe(moves);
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
  const held = fleetMotion(motion, next.at + 60_000);
  expect(held[0]!.lat).toBeGreaterThan(next.lat);
  expect(fleetMotion(motion, next.at + 120_000)).toEqual(held);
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
  // 0.004 degrees in 40 seconds, so 10 seconds on is 0.001 further, not the 0.002 a 20-second gap would give.
  expect(fleetMotion(going, moved.at + 10_000)[0]!.lat).toBeCloseTo(40.905, 8);
});

it('keeps a repeated position on its first one-minute window', () => {
  const motion = startFleetMotion(previous, newest, SECOND.at);
  const again: FleetVehicle = { ...SECOND, at: SECOND.at + 50_000 };
  const next = startFleetMotion(newest, packet([again]), again.at, motion);
  const end = fleetMotion(motion, SECOND.at + 60_000)[0]!;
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
  const [mid] = fleetMotion(glided, now + 1000);
  expect(mid!.lat).toBeCloseTo((older.lat + old.lat) / 2, 8);
  expect(fleetMotion(glided, now + 2000)).toEqual([old]);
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
