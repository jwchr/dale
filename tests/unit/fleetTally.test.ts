import { expect, it } from 'vitest';
import { FLEET_SOURCE, FLEET_TRAIN_SOURCE, FLEET_MAX, FLEET_MAX_AGE_MS, FLEET_WAS_MAX, fleetMaxAgeMs, readFleet, readFleet2 } from '../../src/domain/fleet';
import { STATS_ROUTES } from '../../src/domain/stats';
import { createStatsTally } from '../../worker/stats-tally';
import type { CountyShapes } from '../../worker/county-shapes';
import { bus, giveAnswer } from '../helpers/stats';

const start = Date.parse('2026-12-07T03:00:00-05:00');
const counties: CountyShapes = [{ name: 'Bergen', rings: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }];
const busId = '61037', railId = 'synth-rail-91';
const rows = (lon: number) => [bus(busId, lon, 0.234567, ' 165 '), bus(railId, lon, 0.234567, ' HBLR ')];

it('lists reporting buses and light rail without changing any public Stats fields or mileage', () => {
  const tally = createStatsTally({ now: start, counties }), end = start + 60_000;
  tally.addVehicleAnswer(giveAnswer(rows(0.123456)), start);
  const moved = rows(0.133456);
  tally.addVehicleAnswer(giveAnswer([...moved, ...moved]), end);
  const fleet = tally.fleet(end)!;
  expect(fleet).toMatchObject({ v: 1, source: FLEET_SOURCE, sourceAt: end, receivedAt: end });
  expect(fleet.vehicles).toHaveLength(2);
  expect(fleet.vehicles).toEqual(expect.arrayContaining([
    { key: expect.any(String), route: '165', kind: 'bus', lat: 0.23457, lon: 0.13346, at: end },
    { key: expect.any(String), route: 'HBLR', kind: 'lightrail', lat: 0.23457, lon: 0.13346, at: end },
  ]));
  expect(fleet.vehicles.map(v => v.key)).toEqual(fleet.vehicles.map(v => v.key).sort());
  expect(readFleet(fleet)).toEqual(fleet);

  // A 0.01-degree move this close to the equator is about 0.69 miles in 60 seconds, within the 70 mph limit.
  const region = { now: 1, hourly: [1, ...Array(23).fill(null)], peak: { count: 1, at: start }, miles: 1 };
  expect(tally.snapshot(end)).toEqual({
    statsVersion: 1, sourceAt: end, generatedAt: end, serviceDay: '2026-12-07', since: '2026-12-07',
    gaps: [], milesRestartAt: null, regions: { nj: region, north: region, bergen: region, lines: region },
    lines: Object.fromEntries(STATS_ROUTES.map(route => [route, route === '165'
      ? { now: 1, firstSeenAt: start, lastSeenAt: end } : { now: 0, firstSeenAt: null, lastSeenAt: null }])),
  });
});

it('never serves a position more than two minutes old, however fresh the answer', () => {
  const tally = createStatsTally({ now: start });
  tally.addVehicleRows(rows(0.123456), start);
  const boundary = start + FLEET_MAX_AGE_MS;
  tally.addVehicleRows([bus('61038', 0.12, 0.23, '163')], boundary);
  expect(tally.fleet(boundary)?.vehicles).toHaveLength(3);
  tally.addVehicleRows([], boundary + 1);
  const sourceAt = boundary + 1;
  expect(tally.fleet(sourceAt)?.vehicles.map(v => v.route)).toEqual(['163']);
  expect(tally.fleet(sourceAt + FLEET_MAX_AGE_MS - 1)?.vehicles).toHaveLength(1);
  // The 163 was last seen one millisecond before this answer, so it ages out while the answer is still current.
  expect(tally.fleet(sourceAt + FLEET_MAX_AGE_MS)).toMatchObject({ sourceAt, vehicles: [] });
  expect(tally.fleet(sourceAt + FLEET_MAX_AGE_MS + 1)).toMatchObject({ sourceAt, vehicles: [] });
});

it('keeps keys opaque and stable after a vehicle disappears, and rotates them at 3 AM Eastern', () => {
  const before = Date.parse('2026-12-08T02:53:00-05:00');
  const last = before + 6 * 60_000;
  const tally = createStatsTally({ now: before });
  tally.addVehicleRows(rows(0.1), before);
  const original = tally.fleet(before)!.vehicles.map(v => v.key);
  for (const key of original) {
    expect(key).not.toContain(busId);
    expect(key).not.toContain(railId);
  }
  tally.addVehicleRows([], last - 30_000);
  expect(tally.fleet(last - 30_000)?.vehicles).toEqual([]);
  tally.addVehicleRows(rows(0.11), last);
  expect(tally.fleet(last)?.vehicles.map(v => v.key)).toEqual(original);
  const next = last + 60_000;
  // The 2:59 answer keeps its own day's keys when read after 3 AM; only a new answer gets the new day's keys.
  expect(tally.fleet(next)?.vehicles.map(v => v.key)).toEqual(original);
  tally.addVehicleRows(rows(0.12), next);
  const rotated = tally.fleet(next)!.vehicles.map(v => v.key);
  expect(rotated).toHaveLength(2);
  for (const key of rotated) expect(original).not.toContain(key);
});

it('restores legacy fixes for Stats mileage and waits for a new answer for fleet routes', () => {
  const first = createStatsTally({ now: start, counties }), end = start + 60_000;
  first.addVehicleRows([bus(busId, 0.123456, 0.234567)], start);
  const { public: snapshot, private: totals, pending } = JSON.parse(first.serialize());
  const oldCheckpoint = JSON.stringify({ public: snapshot, private: totals, pending, fixes: [[busId, 0.234567, 0.123456, start]] });
  const restored = createStatsTally({ now: end, counties });
  expect(restored.restore(oldCheckpoint)).toBe(true);
  expect(restored.snapshot(end)).toEqual(first.snapshot(end));
  expect(restored.fleet(end)).toMatchObject({ sourceAt: start, vehicles: [] });
  restored.addVehicleRows(rows(0.133456), end);
  expect(restored.snapshot(end)).toMatchObject({ milesRestartAt: null, regions: { nj: { now: 1, miles: 1 } } });
  expect(restored.fleet(end)?.vehicles).toHaveLength(2);
});

it('restores route, kind and exact same keys from the new private checkpoint', () => {
  const first = createStatsTally({ now: start });
  first.addVehicleRows(rows(0.123456), start);
  const checkpoint = first.serialize(), restored = createStatsTally({ now: start });
  expect(restored.restore(checkpoint)).toBe(true);
  expect(restored.fleet(start)).toEqual(first.fleet(start));
  expect(restored.fleet(start)?.vehicles).toHaveLength(2);
  expect(JSON.stringify(JSON.parse(checkpoint).public)).not.toMatch(/HBLR|61037|synth-rail-91|0\.123456|fleetSeed/);
});

it('drops empty or oversized routes and caps the key-sorted statewide answer', () => {
  const tally = createStatsTally({ now: start });
  tally.addVehicleRows([
    bus('61037', 0.1, 0.2, '   '), bus('61038', 0.1, 0.2, '1234567890123'),
    ...Array.from({ length: FLEET_MAX + 1 }, (_, i) => bus(String(i + 70_000), 0.1, 0.2, '163')),
  ], start);
  const packet = tally.fleet(start)!;
  expect(packet.vehicles).toHaveLength(FLEET_MAX);
  expect(packet.vehicles.every(v => v.route === '163')).toBe(true);
  expect(packet.omitted).toBe(1);
  expect(tally.fleet2(start)?.omitted).toBe(1);
  const keys = packet.vehicles.map(v => v.key);
  expect(keys).toEqual([...new Set(keys)].sort());
  expect(readFleet(packet)).toEqual(packet);
});

it('says "try again" (null), not "nothing yet", while the saved answer is ahead of the clock', () => {
  const tally = createStatsTally({ now: start });
  expect(tally.fleet(start)).toBeUndefined();
  expect(tally.addVehicleRows([], start)).toBe(true);
  expect(tally.fleet(start - 30_000)).toBeNull();
  expect(tally.fleet(start)).toMatchObject({ source: FLEET_SOURCE, vehicles: [] });
});

it('does not carry a position from before 3 AM into the new day under a new key', () => {
  const before = Date.parse('2026-12-08T02:59:30-05:00'), after = before + 60_000;
  const tally = createStatsTally({ now: before });
  tally.addVehicleRows(rows(0.1), before);
  expect(tally.fleet(before)?.vehicles).toHaveLength(2);
  // The first answer after 3 AM leaves the light rail car out; its 2:59 position is still under two minutes old.
  tally.addVehicleRows([bus(busId, 0.11, 0.234567, ' 165 ')], after);
  expect(tally.fleet(after)?.vehicles.map(v => [v.route, v.at])).toEqual([['165', after]]);
});

it('publishes rounded train fixes with opaque daily keys and drops expired reports and sources', () => {
  const before = start - 30_000, after = start + 30_000;
  const tally = createStatsTally({ now: before });
  const id = 'synthetic-nec-id', fix = { id, route: 'NEC', lat: 0.234567, lon: 0.123456, at: before - 1_000 };
  const trains = { sourceAt: before, fixes: [fix, { ...fix, id: 'synthetic-stale', at: before - fleetMaxAgeMs('train') - 1 }] };
  expect(tally.fleet2(before)).toBeUndefined();
  // Trains show even before the first bus answer of the day.
  expect(tally.fleet2(before, trains)).toMatchObject({ sources: { train: { source: FLEET_TRAIN_SOURCE, sourceAt: before } }, vehicles: [{ kind: 'train', route: 'NEC', at: fix.at }] });

  tally.addVehicleRows(rows(0.123456), before);
  const packet = tally.fleet2(before, trains)!;
  const [train] = packet.vehicles.filter(vehicle => vehicle.kind === 'train');
  expect(train).toEqual({ key: expect.any(String), kind: 'train', route: 'NEC', lat: 0.23457, lon: 0.12346, at: fix.at });
  expect(packet.vehicles).toEqual([...tally.fleet(before)!.vehicles, train]);
  expect(JSON.stringify(packet)).not.toContain(id);
  expect(readFleet2(packet)).toEqual(packet);
  expect(tally.fleet2(before - 1, trains)).toBeNull();
  expect(tally.fleet2(after, trains)?.vehicles.find(vehicle => vehicle.kind === 'train')?.key).toBe(train!.key);
  const nextAnswer = { sourceAt: after, fixes: [{ ...fix, at: after - 1_000 }] };
  const rotated = tally.fleet2(after, nextAnswer)?.vehicles.find(vehicle => vehicle.kind === 'train');
  expect(rotated?.key).toEqual(expect.any(String));
  expect(rotated?.key).not.toBe(train!.key);
  const atLimit = tally.fleet2(before + FLEET_MAX_AGE_MS, trains, fleetMaxAgeMs('train'));
  expect(atLimit?.sources.train?.sourceAt).toBe(before);
  // The answer is still inside the two-minute rule, and on the newest list a train's own report may be up to five minutes old (D118).
  expect(atLimit?.vehicles.filter(vehicle => vehicle.kind === 'train')).toHaveLength(1);
  expect(tally.fleet2(before + FLEET_MAX_AGE_MS + 1, trains)?.sources).not.toHaveProperty('train');
});

it('serves a train whose report is minutes old while the answer is fresh, and drops it at five minutes (D118)', () => {
  const tally = createStatsTally({ now: start });
  const fix = { id: 'synthetic-late', route: 'PASC', lat: 0.2, lon: 0.1, at: start - 200_000 };
  const five = fleetMaxAgeMs('train');
  // The list older app copies read keeps the two-minute rule for trains too.
  expect(tally.fleet2(start, { sourceAt: start, fixes: [fix] })?.vehicles).toEqual([]);
  const served = tally.fleet2(start, { sourceAt: start, fixes: [fix] }, five);
  expect(served?.vehicles).toEqual([expect.objectContaining({ kind: 'train', route: 'PASC', at: fix.at })]);
  expect(readFleet2(served)).toEqual(served);
  const limit = start - fleetMaxAgeMs('train');
  expect(tally.fleet2(start, { sourceAt: start, fixes: [{ ...fix, at: limit }] }, five)?.vehicles).toHaveLength(1);
  expect(tally.fleet2(start, { sourceAt: start, fixes: [{ ...fix, at: limit - 1 }] }, five)?.vehicles).toEqual([]);
});

it('keeps the combined fleet within the cap and still names an empty rail answer', () => {
  const tally = createStatsTally({ now: start });
  tally.addVehicleRows(Array.from({ length: FLEET_MAX - 1 }, (_, n) => bus(`synthetic-${n}`, 0.1, 0.2)), start);
  const packet = tally.fleet2(start, { sourceAt: start, omitted: 3, fixes: ['SYNTH_ONE', 'SYNTH_TWO'].map(id => ({
    id, route: 'PASC', lat: 0.2, lon: 0.1, at: start,
  })) })!;
  expect(packet.vehicles).toHaveLength(FLEET_MAX);
  expect(packet.vehicles.filter(vehicle => vehicle.kind === 'train')).toHaveLength(1);
  expect(readFleet2(packet)?.omitted).toBe(4);
  expect(tally.fleet2(start, { sourceAt: start, fixes: [] })?.sources.train).toEqual({ source: FLEET_TRAIN_SOURCE, sourceAt: start });
});

it('lists a full bus as full, forgets it when the next answer does not say so, and keeps it over a restart', () => {
  const tally = createStatsTally({ now: start });
  const withLoad = (load: string, lon: number) => rows(lon).map(row => ({ ...row, VehiclePassengerLoad: load }));
  tally.addVehicleRows(withLoad('FULL', 0.12), start);
  // NJ Transit's light rail rows never carry a real reading, so only the bus is marked.
  const loads = (t: typeof tally, at: number) => Object.fromEntries(t.fleet(at)!.vehicles.map(v => [v.kind, v.load]));
  expect(loads(tally, start)).toEqual({ bus: 'full', lightrail: undefined });
  const restored = createStatsTally({ now: start + 1000 });
  expect(restored.restore(tally.serialize())).toBe(true);
  expect(loads(restored, start + 1000)).toEqual({ bus: 'full', lightrail: undefined });
  tally.addVehicleRows(withLoad('HALF_EMPTY', 0.13), start + 60_000);
  expect(loads(tally, start + 60_000)).toEqual({ bus: undefined, lightrail: undefined });
});

it("gives a map that has just opened each vehicle's last two minutes, and no other list (Jeff, Dec 29, 2026)", () => {
  const tally = createStatsTally({ now: start }), step = 30_000, at = (i: number) => start + i * step;
  // It drives, stands for one report, and drives on: the place it stood at counts once, from when it was first there.
  const lons = [0.1, 0.101, 0.102, 0.102, 0.103];
  lons.forEach((lon, i) => tally.addVehicleRows(rows(lon), at(i)));
  const list = tally.fleet2(at(4), undefined, undefined, true)!;
  expect(list.vehicles).toHaveLength(2);
  for (const vehicle of list.vehicles) {
    expect(vehicle).toMatchObject({ lon: 0.103, at: at(4) });
    // The first place is two minutes old by now, past the limit any place is served under (D115).
    expect(vehicle.was).toEqual([[0.23457, 0.101, at(1)], [0.23457, 0.102, at(2)]]);
  }
  expect(readFleet2(JSON.parse(JSON.stringify(list)))).toEqual(list);
  for (const plain of [tally.fleet(at(4))!, tally.fleet2(at(4))!]) expect(plain.vehicles.some(vehicle => 'was' in vehicle)).toBe(false);
  // A minute later, with no new report, one more has aged out.
  expect(tally.fleet2(at(6), undefined, undefined, true)!.vehicles[0]!.was).toBeUndefined();
});

it('keeps the earlier places through a save, since the server forgets everything else between two answers', () => {
  // Each answer is read by a tally that woke from the last one's save, as it is live (Neon on #692).
  const at = (i: number) => start + i * 30_000, wake = (saved: string | undefined, now: number) => {
    const tally = createStatsTally({ now });
    if (saved) expect(tally.restore(saved, now)).toBe(true);
    return tally;
  };
  let saved: string | undefined;
  for (const i of [0, 1, 2]) {
    const tally = wake(saved, at(i));
    tally.addVehicleRows(rows(0.1 + i / 1000), at(i));
    saved = tally.serialize();
  }
  const list = wake(saved, at(2) + 5_000).fleet2(at(2) + 5_000, undefined, undefined, true)!;
  expect(list.vehicles).toHaveLength(2);
  for (const { was } of list.vehicles) expect(was).toEqual([[0.23457, 0.1, at(0)], [0.23457, 0.101, at(1)]]);
  // A trail that cannot be read is left out, and never costs the vehicle.
  const broken = JSON.parse(saved!);
  for (const row of [...broken.fixes, ...broken.railFixes]) row[7] = [[0.2, 0.1, at(5)]];
  const kept = wake(JSON.stringify(broken), at(2)).fleet2(at(2), undefined, undefined, true)!;
  expect(kept.vehicles).toHaveLength(2);
  expect(kept.vehicles.some(vehicle => 'was' in vehicle)).toBe(false);
});

it('never serves a place a bus was at before it had a route (D115)', () => {
  const tally = createStatsTally({ now: start });
  tally.addVehicleRows([bus(busId, 0.1, 0.234567, '')], start);
  tally.addVehicleRows([bus(busId, 0.101, 0.234567, ' 165 ')], start + 30_000);
  tally.addVehicleRows([bus(busId, 0.102, 0.234567, ' 165 ')], start + 60_000);
  expect(tally.fleet2(start + 60_000, undefined, undefined, true)!.vehicles.map(vehicle => vehicle.was)).toEqual([[[0.23457, 0.101, start + 30_000]]]);
});

it('serves no place a train was at before the 3 AM change of keys', () => {
  const three = Date.parse('2026-12-08T03:00:00-05:00'), now = three + 30_000, night = createStatsTally({ now: three - 60_000 });
  [-30_000, 0, 30_000].forEach((ms, i) => night.addVehicleRows(rows(0.1 + i / 1000), three + ms));
  const trains = { sourceAt: now, fixes: [{ id: 'synthetic', route: 'PASC', lat: 40.8, lon: -74.05, at: now,
    was: [[40.79, -74.05, three - 20_000], [40.795, -74.05, three + 5_000]] as const }] };
  const train = night.fleet2(now, trains, undefined, true)!.vehicles.find(vehicle => vehicle.kind === 'train');
  expect(train!.was).toEqual([[40.795, -74.05, three + 5_000]]);
});

it('keeps few earlier places however often a vehicle reports, and none from before the 3 AM change of keys', () => {
  const often = createStatsTally({ now: start });
  for (let i = 0; i < 12; i++) often.addVehicleRows(rows(0.1 + i / 10_000), start + i * 5_000);
  expect(often.fleet2(start + 55_000, undefined, undefined, true)!.vehicles[0]!.was).toHaveLength(FLEET_WAS_MAX);
  const three = Date.parse('2026-12-08T03:00:00-05:00'), night = createStatsTally({ now: three - 60_000 });
  [-60_000, -30_000, 0, 30_000].forEach((ms, i) => night.addVehicleRows(rows(0.1 + i / 1000), three + ms));
  expect(night.fleet2(three + 30_000, undefined, undefined, true)!.vehicles[0]!.was).toEqual([[0.23457, 0.102, three]]);
});

const noon = start + 9 * 3600_000;
/** Rows Dale made from the main GPS feed, which gives each bus's own report time. */
const own = (lon: number, reportedAt: number, id = busId) => ({ ...bus(id, lon, 0.234567, ' 165 '), reportedAt });

it('puts a bus where the main GPS feed has it, with its own report time, and leaves Stats alone (Jeff, Dec 29, 2026)', () => {
  const tally = createStatsTally({ now: noon }), plain = createStatsTally({ now: noon });
  for (const t of [tally, plain]) t.addVehicleRows(rows(0.1), noon);
  tally.addOwnPlaces([own(0.1004, noon - 6_000)], noon + 100);
  tally.addOwnPlaces([own(0.101, noon + 9_000), own(0.5, noon + 9_000, '61999')], noon + 15_000);
  // The list comes 30 seconds later with a place the bus was at long before.
  for (const t of [tally, plain]) t.addVehicleRows(rows(0.1005), noon + 30_000);
  const now = noon + 31_000, list = tally.fleet2(now, undefined, undefined, true)!;
  expect(list.sources.bus).toEqual({ source: 'NJ Transit', sourceAt: noon + 30_000 });
  const vehicle = (kind: string) => list.vehicles.find(v => v.kind === kind);
  // The second bus drives too, though the list leaves it out.
  expect(list.vehicles.filter(v => v.kind === 'bus').map(v => v.lon).sort()).toEqual([0.101, 0.5]);
  expect(list.vehicles.find(v => v.lon === 0.101)).toMatchObject({ route: '165', at: noon + 9_000, was: [[0.23457, 0.1004, noon - 6_000]] });
  // The main feed did not name this car: the list still places it.
  expect(vehicle('lightrail')).toMatchObject({ lon: 0.1005, at: noon + 30_000 });
  expect(readFleet2(JSON.parse(JSON.stringify(list)))).toEqual(list);
  expect(tally.snapshot(now)).toEqual(plain.snapshot(now));
});

it('answers with a main feed place newer than the list, in every version of the answer', () => {
  const tally = createStatsTally({ now: noon });
  tally.addVehicleRows(rows(0.1), noon);
  tally.addOwnPlaces([own(0.102, noon + 12_000)], noon + 15_000);
  const now = noon + 16_000;
  expect(readFleet(tally.fleet(now))!.sourceAt).toBe(noon + 15_000);
  expect(readFleet2(tally.fleet2(now))!.vehicles.find(v => v.kind === 'bus')!.at).toBe(noon + 12_000);
});

it('takes no older or unreadable main feed place, and drops a bus that stopped reporting though the list repeats it (D114)', () => {
  const tally = createStatsTally({ now: noon }), at = (now: number) => tally.fleet(now)!.vehicles.find(v => v.kind === 'bus');
  tally.addVehicleRows(rows(0.1), noon);
  expect(tally.addOwnPlaces([own(0.101, noon - 5_000)], noon + 1_000)).toBe(true);
  expect(tally.addOwnPlaces([own(0.3, noon - 4_000)], noon + 1_000)).toBe(false);
  tally.addOwnPlaces([own(0.2, noon - 6_000), own(0.2, noon + 90_000), own(0.2, NaN), { ...own(0.2, 0), reportedAt: '5' }], noon + 16_000);
  expect(at(noon + 16_000)).toMatchObject({ lon: 0.101, at: noon - 5_000 });
  for (let i = 1; i <= 4; i++) { tally.addOwnPlaces([], noon + i * 30_000 - 1_000); tally.addVehicleRows(rows(0.1), noon + i * 30_000); }
  expect(tally.fleet(noon + 120_000)!.vehicles.map(v => v.kind)).toEqual(['lightrail']);
});

it.each([['at speed', 0.002, false], ['in slow traffic', 0.0002, false], ['with a restart after every answer', 0.002, true]] as const)(
  'follows a bus the main feed dropped by its new places on the list, %s, as after midnight, until it only repeats (Codex and Greptile on #706)', (_, pace, restarts) => {
    let tally = createStatsTally({ now: noon });
    const bused = (now: number) => tally.fleet(now)!.vehicles.filter(v => v.kind === 'bus' && v.lon !== 0.5);
    tally.addOwnPlaces([own(0.1, noon - 5_000)], noon - 1_000);
    tally.addVehicleRows(rows(0.1), noon);
    // The feed goes on answering, without this bus. The list first repeats it, then has it driving on, then repeats again.
    const step = (i: number, lon: number) => {
      const at = noon + i * 30_000;
      tally.addOwnPlaces([own(0.5, at - 5_000, '61999')], at - 1_000);
      // The list names some buses twice in one answer: the first row counts (Neon on #706).
      tally.addVehicleRows([bus(busId, lon, 0.234567, ' 165 '), bus(busId, 0.3, 0.234567, ' 165 ')], at);
      if (restarts) { const saved = tally.serialize(); tally = createStatsTally({ now: at }); expect(tally.restore(saved, at)).toBe(true); }
    };
    step(1, 0.1); expect(bused(noon + 30_000)).toMatchObject([{ lon: 0.1, at: noon - 5_000 }]);
    for (const i of [2, 3, 4]) step(i, 0.1 + i * pace);
    expect(bused(noon + 120_000)).toMatchObject([{ lon: +(0.1 + 4 * pace).toFixed(5), at: noon + 120_000, route: '165' }]);
    for (const i of [5, 6, 7, 8]) step(i, 0.1 + 4 * pace);
    expect(bused(noon + 240_000)).toEqual([]);
  });

it('does not take the list\'s old place for a new one when both feeds answer at the same millisecond', () => {
  const tally = createStatsTally({ now: noon });
  tally.addVehicleRows(rows(0.1), noon);
  tally.addOwnPlaces([own(0.103, noon)], noon + 1_000);
  // The main feed reported this bus 30 seconds ago; the list, always behind, has it further back.
  tally.addVehicleRows(rows(0.101), noon + 30_000);
  expect(tally.fleet(noon + 31_000)!.vehicles.filter(v => v.kind === 'bus')).toMatchObject([{ lon: 0.103, at: noon }]);
});

it('keeps every bus on the map from the halfway answers alone while the polls between them fail (CodeRabbit on #706)', () => {
  const tally = createStatsTally({ now: noon });
  tally.addVehicleRows(rows(0.1), noon);
  for (let i = 1; i <= 6; i++) tally.addOwnPlaces([own(0.1 + i / 1000, noon + i * 30_000 - 5_000)], noon + i * 30_000);
  expect(tally.fleet(noon + 181_000)!.vehicles).toMatchObject([{ kind: 'bus', lon: 0.106 }]);
});

it('takes a report stamped a little ahead of Dale\'s clock as one from now, and none from further ahead', () => {
  const tally = createStatsTally({ now: noon }), at = (now: number) => tally.fleet(now)!.vehicles.find(v => v.kind === 'bus');
  tally.addVehicleRows(rows(0.1), noon);
  tally.addOwnPlaces([own(0.101, noon + 3_000)], noon + 1_000);
  expect(at(noon + 1_000)).toMatchObject({ lon: 0.101, at: noon + 1_000 });
  tally.addOwnPlaces([own(0.2, noon + 600_000)], noon + 15_000);
  expect(at(noon + 15_000)).toMatchObject({ lon: 0.101 });
});

it('goes back to the places of the list when the main feed is silent', () => {
  const tally = createStatsTally({ now: noon });
  tally.addVehicleRows(rows(0.1), noon);
  tally.addOwnPlaces([own(0.101, noon - 5_000)], noon + 1_000);
  for (const i of [1, 2, 3]) tally.addVehicleRows(rows(0.1 + i / 1000), noon + i * 30_000);
  const list = tally.fleet2(noon + 90_000, undefined, undefined, true)!, found = list.vehicles.find(v => v.kind === 'bus')!;
  expect(list.sources.bus!.source).toBe(FLEET_SOURCE);
  expect(found).toMatchObject({ lon: 0.103, at: noon + 90_000 });
  expect(readFleet2(list)).toEqual(list);
});

it('keeps the main feed places through a save, and leaves out one that cannot be read', () => {
  const tally = createStatsTally({ now: noon }), now = noon + 20_000;
  tally.addVehicleRows(rows(0.1), noon);
  tally.addOwnPlaces([own(0.101, noon - 5_000)], noon + 1_000);
  tally.addOwnPlaces([own(0.102, noon + 9_000)], noon + 15_000);
  const saved = tally.serialize(), wake = (json: string) => { const t = createStatsTally({ now }); expect(t.restore(json, now)).toBe(true); return t.fleet2(now, undefined, undefined, true); };
  expect(wake(saved)).toEqual(tally.fleet2(now, undefined, undefined, true));
  const broken = JSON.parse(saved);
  expect(broken.owns[0]).toHaveLength(6);
  // Once it is silent for longer than the map shows a bus, the save drops where it came from, and stays small.
  tally.addOwnPlaces([own(0.5, noon + 170_000, '61999')], noon + 175_000);
  expect(JSON.parse(tally.serialize()).owns[0]).toHaveLength(5);
  broken.owns[0][1] = 95;
  expect(wake(JSON.stringify(broken))!.vehicles.find(v => v.kind === 'bus')).toMatchObject({ lon: 0.1, at: noon });
});

it('shows a bus between trips on the route the list gives it, and never one with no route at all (D115)', () => {
  const tally = createStatsTally({ now: noon }), blank = (id: string, lon: number, at: number) => ({ ...bus(id, lon, 0.234567, ''), reportedAt: at });
  tally.addVehicleRows([bus(busId, 0.1, 0.234567, ' 165 '), bus('61038', 0.1, 0.234567, '')], noon);
  tally.addOwnPlaces([blank(busId, 0.101, noon - 5_000), blank('61038', 0.101, noon - 5_000), blank('61039', 0.101, noon - 5_000)], noon + 1_000);
  expect(tally.fleet(noon + 2_000)!.vehicles).toEqual([expect.objectContaining({ route: '165', lon: 0.101 })]);
});

it('changes every key at 3 AM for main feed places too', () => {
  const three = Date.parse('2026-12-08T03:00:00-05:00'), night = createStatsTally({ now: three - 60_000 });
  night.addVehicleRows([bus(busId, 0.1, 0.234567, ' 165 ')], three - 30_000);
  night.addOwnPlaces([own(0.101, three - 40_000)], three - 29_000);
  const before = night.fleet(three - 20_000)!.vehicles[0]!.key;
  night.addOwnPlaces([own(0.102, three - 5_000)], three + 1_000);
  expect(night.fleet(three + 2_000)!.vehicles).toEqual([]);
  night.addOwnPlaces([own(0.103, three + 9_000)], three + 15_000);
  const after = night.fleet2(three + 16_000, undefined, undefined, true)!.vehicles[0]!;
  expect(after.key).not.toBe(before);
  expect(after.was).toBeUndefined();
});
