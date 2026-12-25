import { describe, expect, it } from 'vitest';
import { createNormalizer } from '../../worker/normalize';
import { createSecondFeed, SECOND_FEED_MAX_GAP_MS, standIns } from '../../worker/second-feed';
import { LIVE_MAX_AGE_MS } from '../../src/domain/liveBus';
import { binaryFeed, descriptor, liveDataset, NOW, vehicle } from '../helpers/liveBus';

const POLL = 30_000;
const row = (patch: Record<string, unknown> = {}) => ({ VehicleID: 'bus-A', VehicleRoute: '165', VehicleInternalTripNumber: 'T1',
  VehicleLat: '40.89', VehicleLong: '-74.04', VehicleScheduledDeparture: '11/5/2026 11:41:00 PM', VehicleSecondsLate: null, ...patch });
/** Reads a first answer with every bus somewhere else, so the second one shows each of them at a new place. */
const moved = (rows: Record<string, unknown>[], ds = liveDataset) => {
  const take = createSecondFeed(ds);
  expect(take(rows.map(r => ({ ...r, VehicleLat: '40.80' })), NOW - POLL)).toEqual([]);
  return { take, found: take(rows, NOW) };
};

describe('positions from the second bus feed', () => {
  it('puts a bus on the trip its row names, timed when the new place first arrived', () => {
    expect(moved([row()]).found).toEqual([{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: NOW, lat: 40.89, lon: -74.04, via: 'busdv2' }]);
  });
  it('lets a bus that stays put grow old instead of looking fresh on every answer', () => {
    const { take } = moved([row()]);
    let last = take([row()], NOW + POLL);
    for (let at = NOW + 2 * POLL; at <= NOW + 150_000; at += POLL) last = take([row()], at);
    expect(last[0]!.observedAt).toBe(NOW);
    expect(take([row({ VehicleLat: '40.90' })], NOW + 180_000)[0]!.observedAt).toBe(NOW + 180_000);
  });
  it('waits for a bus to move when it has no earlier place to compare', () => {
    const take = createSecondFeed(liveDataset);
    expect(take([row()], NOW)).toEqual([]);
    expect(take([row()], NOW + POLL)).toEqual([]);
    expect(take([row({ VehicleLat: '40.90' })], NOW + 2 * POLL)).toHaveLength(1);
  });
  it('starts over after a gap between answers, when nobody knows when the bus got there', () => {
    const after = (gap: number) => { const take = createSecondFeed(liveDataset); take([row({ VehicleLat: '40.80' })], NOW); return take([row()], NOW + gap); };
    expect(after(SECOND_FEED_MAX_GAP_MS)).toHaveLength(1);
    expect(after(SECOND_FEED_MAX_GAP_MS + 1)).toEqual([]);
  });
  it('forgets a bus that was missing from an answer', () => {
    const { take } = moved([row()]);
    take([], NOW + POLL);
    expect(take([row({ VehicleLat: '40.90' })], NOW + 2 * POLL)).toEqual([]);
  });
  it('ignores an answer that arrives out of order', () => {
    const { take } = moved([row()]);
    expect(take([row({ VehicleLat: '40.80' })], NOW - 1)).toEqual([]);
    expect(take([row()], NOW + POLL)[0]).toMatchObject({ observedAt: NOW, lat: 40.89 });
  });
  it('accepts the plain route number for a lettered trip, and no other route', () => {
    const lettered = structuredClone(liveDataset);
    lettered.routes.find(r => r.shortName === '165')!.shortName = '165T';
    expect(moved([row()], lettered).found).toHaveLength(1);
    for (const VehicleRoute of ['163', '16', '165T', '', null]) expect(moved([row({ VehicleRoute })]).found, String(VehicleRoute)).toEqual([]);
  });
  it('counts repeated rows once and drops a bus whose rows disagree', () => {
    expect(moved([row(), row()]).found).toHaveLength(1);
    for (const other of [{ VehicleLat: '40.91' }, { VehicleInternalTripNumber: 'T2' }, { VehicleRoute: '163' }, { VehicleLat: '' }])
      expect(moved([row(), row(other)]).found, JSON.stringify(other)).toEqual([]);
  });
  it('names no bus when two are on the same trip', () => {
    expect(moved([row(), row({ VehicleID: 'bus-B', VehicleLong: '-74.05' })]).found).toEqual([]);
  });
  it('refuses unknown trips, days without service, bad places and rows that are not buses', () => {
    for (const bad of [{ VehicleInternalTripNumber: 'nope' }, { VehicleInternalTripNumber: null }, { VehicleLat: '0', VehicleLong: '0' }, { VehicleLong: 'x' }, { VehicleID: '' }])
      expect(moved([row(bad)]).found, JSON.stringify(bad)).toEqual([]);
    const closed = structuredClone(liveDataset);
    for (const cal of Object.values(closed.calendars)) cal.removed = [...cal.removed, '20261104'];
    expect(moved([row()], closed).found).toEqual([]);
    expect(createSecondFeed(liveDataset)([null, 'x', 7, [], {}], NOW)).toEqual([]);
  });
});

describe('when a second-feed position may stand in', () => {
  const second = [{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: NOW - 10_000, lat: 40.89, lon: -74.04 }];
  const main = (entities: Record<string, unknown>[], patch = {}) =>
    createNormalizer(liveDataset)(binaryFeed(entities.map((v, i) => ({ id: String(i), vehicle: vehicle(v) })), patch), 'vehicles', NOW);
  it('fills a trip and bus the main feed no longer lists', () => {
    expect(standIns(main([]), second, NOW)).toEqual(second);
  });
  it('fills in once the main feed\'s own report is too old, not before', () => {
    expect(standIns(main([{ timestamp: (NOW - LIVE_MAX_AGE_MS) / 1000 }]), second, NOW)).toEqual([]);
    expect(standIns(main([{ timestamp: (NOW - LIVE_MAX_AGE_MS) / 1000 - 1 }]), second, NOW)).toEqual(second);
  });
  it('leaves a trip alone when the main feed has another bus on it', () => {
    expect(standIns(main([{ vehicle: { id: 'bus-B' } }]), second, NOW)).toEqual([]);
  });
  it('leaves a bus alone when the main feed has it on another trip, known to Dale or not', () => {
    expect(standIns(main([{ trip: { ...descriptor, tripId: 'elsewhere' } }]), second, NOW)).toEqual([]);
  });
  it('adds nothing when the main feed is missing, old or unreadable, or the place is old', () => {
    expect(standIns(undefined, second, NOW)).toEqual([]);
    expect(standIns(main([], { timestamp: (NOW - LIVE_MAX_AGE_MS) / 1000 - 1 }), second, NOW)).toEqual([]);
    expect(standIns(createNormalizer(liveDataset)(new Uint8Array([1, 2]), 'vehicles', NOW), second, NOW)).toEqual([]);
    expect(standIns(main([]), [{ ...second[0]!, observedAt: NOW - LIVE_MAX_AGE_MS - 1 }], NOW)).toEqual([]);
  });
});
