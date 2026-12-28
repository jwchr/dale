import { describe, expect, it } from 'vitest';
import { CORRIDOR_BUSES_MAX, describeTrips, readCorridorBuses, summarizeCorridorBuses } from '../../src/domain/corridorBuses';
import { LIVE_MAX_AGE_MS } from '../../src/domain/liveBus';
import type { VehicleObservation } from '../../src/domain/lock';

const now = Date.parse('2026-12-22T19:00:00Z');
const ds = {
  routes: [{ id: 'r165', shortName: '165', longName: '' }, { id: 'r166', shortName: '166T', longName: '' }],
  patterns: [
    { id: 'p1', routeId: 'r165', directionId: 0 as const, headsign: 'Westwood', stopIds: [] },
    { id: 'p2', routeId: 'r166', directionId: 1 as const, headsign: 'New York', stopIds: [] },
  ],
  trips: [
    { id: 'T1', patternId: 'p1', serviceId: 's', times: [] }, { id: 'T2', patternId: 'p2', serviceId: 's', times: [] },
    { id: 'T3', patternId: 'p1', serviceId: 's', times: [] },
  ],
};
const describeTrip = describeTrips(ds);
const seen = (vehicleId: string, trip: string, ageMs: number, lat = 40.7571234, lon = -73.9912345): VehicleObservation =>
  ({ tripInstanceId: `${trip}@20261222`, vehicleId, observedAt: now - ageMs, lat, lon });

describe('every reporting bus for the map', () => {
  it('gives each fresh bus its route, headsign, place and report time, and never a vehicle number', () => {
    const buses = summarizeCorridorBuses([seen('7001', 'T2', 20_000), seen('7002', 'T1', 5_000)], describeTrip, now);
    expect(buses).toEqual([
      { trip: 'T1@20261222', route: '165', headsign: 'Westwood', lat: 40.75712, lon: -73.99123, observedAt: now - 5_000 },
      { trip: 'T2@20261222', route: '166T', headsign: 'New York', lat: 40.75712, lon: -73.99123, observedAt: now - 20_000 },
    ]);
    expect(JSON.stringify(buses)).not.toContain('700');
  });

  it('keeps only the newest report of a bus', () => {
    const buses = summarizeCorridorBuses([seen('7001', 'T1', 60_000, 40.1, -74.1), seen('7001', 'T1', 10_000, 40.2, -74.2)], describeTrip, now);
    expect(buses).toHaveLength(1);
    expect(buses[0]).toMatchObject({ lat: 40.2, lon: -74.2, observedAt: now - 10_000 });
  });

  it('leaves out an old report, a report dated ahead, an unknown trip and a trip two buses both claim', () => {
    const buses = summarizeCorridorBuses([
      seen('7001', 'T1', LIVE_MAX_AGE_MS + 1), seen('7002', 'T2', -31_000), seen('7003', 'NOPE', 1_000),
      seen('7004', 'T3', 1_000), seen('7005', 'T3', 2_000),
    ], describeTrip, now);
    expect(buses).toEqual([]);
  });

  it('leaves out a bus whose newest reports share a time but disagree, in either order', () => {
    const a = seen('7001', 'T1', 5_000), moved = seen('7001', 'T1', 5_000, 40.8), otherTrip = seen('7001', 'T2', 5_000);
    expect(summarizeCorridorBuses([a, moved], describeTrip, now)).toEqual([]);
    expect(summarizeCorridorBuses([moved, a], describeTrip, now)).toEqual([]);
    expect(summarizeCorridorBuses([a, otherTrip], describeTrip, now)).toEqual([]);
    expect(summarizeCorridorBuses([a, { ...a }], describeTrip, now)).toHaveLength(1);
    expect(summarizeCorridorBuses([a, moved, seen('7001', 'T1', 1_000)], describeTrip, now)).toHaveLength(1);
  });
  it('still counts the trips an unsure bus names, so another bus on that trip is not shown as certain', () => {
    const a = seen('7001', 'T1', 5_000), moved = seen('7001', 'T1', 5_000, 40.8), other = seen('7002', 'T1', 9_000);
    expect(summarizeCorridorBuses([a, moved, other], describeTrip, now)).toEqual([]);
    const twoTrips = [seen('7001', 'T1', 5_000), seen('7001', 'T2', 5_000), seen('7002', 'T2', 9_000), seen('7003', 'T3', 9_000)];
    expect(summarizeCorridorBuses(twoTrips, describeTrip, now).map(b => b.trip)).toEqual(['T3@20261222']);
  });
  it('keeps every bus of a rush hour, and the app reads them all', () => {
    const rush = Array.from({ length: 600 }, (_, i) => ({ ...seen(`v${i}`, 'T1', 1_000), tripInstanceId: `T1@2026${String(1000 + i)}` }));
    const buses = summarizeCorridorBuses(rush, describeTrip, now);
    expect(buses).toHaveLength(600);
    expect(readCorridorBuses({ v: 1, source: 'NJ Transit', receivedAt: now, buses })?.buses).toEqual(buses);
  });
  it('counts a report exactly at the age limit and caps a huge list', () => {
    expect(summarizeCorridorBuses([seen('7001', 'T1', LIVE_MAX_AGE_MS)], describeTrip, now)).toHaveLength(1);
    const many = Array.from({ length: CORRIDOR_BUSES_MAX + 50 }, (_, i) => ({ ...seen(`v${i}`, 'T1', 1_000), tripInstanceId: `T1@2026${String(1000 + i)}` }));
    expect(summarizeCorridorBuses(many, describeTrip, now)).toHaveLength(CORRIDOR_BUSES_MAX);
  });
});

describe('reading the Worker answer', () => {
  const bus = { trip: 'T1@20261222', route: '165', headsign: 'Westwood', lat: 40.75712, lon: -73.99123, observedAt: now - 5_000 };
  const packet = { v: 1, source: 'NJ Transit', receivedAt: now, buses: [bus] };
  it('accepts a well-formed answer and drops fields it does not know', () => {
    expect(readCorridorBuses({ ...packet, extra: 1, buses: [{ ...bus, vehicleId: '7001' }] })).toEqual(packet);
    expect(readCorridorBuses({ ...packet, buses: [] })?.buses).toEqual([]);
    const second = { ...packet, buses: [{ ...bus, via: 'busdv2' }] };
    expect(readCorridorBuses(second)).toEqual(second);
  });
  it('refuses anything malformed rather than showing part of it', () => {
    for (const bad of [null, 'x', { ...packet, v: 2 }, { ...packet, source: '' }, { ...packet, buses: 'no' },
      { ...packet, buses: [{ ...bus, lat: 91 }] }, { ...packet, buses: [{ ...bus, lon: 'a' }] }, { ...packet, buses: [{ ...bus, route: '' }] },
      { ...packet, buses: [{ ...bus, observedAt: 0 }] }, { ...packet, buses: [null] }, { ...packet, buses: [{ ...bus, via: 'other' }] },
      { ...packet, buses: Array.from({ length: CORRIDOR_BUSES_MAX + 1 }, () => bus) }]) {
      expect(readCorridorBuses(bad)).toBeUndefined();
    }
  });
});
