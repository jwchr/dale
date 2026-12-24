import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DestinationArrival } from '../../src/ui/DestinationArrival';
import { strings } from '../../src/ui/i18n';
import { createBusSession, reduceBusSession, clampFutureStamps } from '../../src/domain/busLock';
import { gpsDestinationArrival, observedDestinationArrival, reportedDestinationArrival, validDestinationArrival, saveLastArrival, readLastArrival, ARRIVAL_KEY, ARRIVAL_RETENTION_MS } from '../../src/domain/destinationArrival';
import { departuresOn } from '../../src/domain/schedule';
import { createNormalizer } from '../../worker/normalize';
import { parseLiveSnapshot, LIVE_SOURCE } from '../../src/domain/liveBus';
import { liveDataset as ds, NOW, vehicle, binaryFeed } from '../helpers/liveBus';
const dep = departuresOn(ds, { stopId: '2', date: '20261104' }).find(d => d.tripId === 'T1')!;
const stop = ds.stops.find(s => s.id === '3')!;
function session(patch = {}) {
  let s = createBusSession(dep, NOW - 600000);
  s = reduceBusSession(s, { type: 'feed_status', state: 'ok', tripInstanceId: dep.tripInstanceId, now: NOW - 1000 });
  return reduceBusSession(s, { type: 'observation', source: 'official', receivedAt: NOW, obs: { tripInstanceId: dep.tripInstanceId, vehicleId: 'bus-A', lat: stop.lat!, lon: stop.lon!, observedAt: NOW - 15000, stopCall: { stopId: '3', stopIndex: 2, status: 'stopped_at' }, ...patch } });
}
it('renders the destination schedule without scanning trips on repeated clock ticks', () => {
  const schedule = structuredClone(ds);
  const render = (now: number) => renderToStaticMarkup(createElement(DestinationArrival, {
    ds: schedule, session: session(), index: 2, now, t: strings.en, lang: 'en', onEvent: () => {},
  }));
  const scan = vi.spyOn(schedule.trips, 'find');
  expect(render(NOW)).toContain(strings.en.arrival.scheduled);
  expect(render(NOW + 1000)).toContain(strings.en.arrival.scheduled);
  expect(scan).not.toHaveBeenCalled();
});
describe('destination evidence is distinct and stable', () => {
  it('freezes first explicit stopped-at observation, keeping schedule and source, through ride completion', () => {
    let s = session(); const arrival = observedDestinationArrival(ds, s, 2, NOW)!;
    expect(arrival).toMatchObject({ source: 'njt_stopped_at', at: NOW - 15000, recordedAt: NOW, tripInstanceId: dep.tripInstanceId, stopId: '3', vehicleId: 'bus-A' });
    expect(arrival.scheduledAt).toBeDefined();
    s = reduceBusSession(s, { type: 'destination_arrival', arrival, now: NOW });
    const later = { ...arrival, at: NOW + 10000, recordedAt: NOW + 10000 };
    s = reduceBusSession(s, { type: 'destination_arrival', arrival: later, now: NOW + 10000 });
    expect(s.destinationArrival).toEqual(arrival);
    expect(reduceBusSession(s, { type: 'end', now: NOW + 20000 }).destinationArrival).toEqual(arrival);
  });
  it.each([
    { stopCall: undefined }, { stopCall: { stopId: '2', stopIndex: 1, status: 'stopped_at' } },
    { lat: 40.8 }, { observedAt: NOW - 180000 }, { tripInstanceId: 'T1@20261105' }, { observedAt: NOW + 1000 },
  ])('never confirms a nearby, stale, boarding, wrong-date or future report: %j', patch => {
    expect(observedDestinationArrival(ds, session(patch), 2, NOW)).toBeUndefined();
  });
  it('blocks staging, skipped destinations, missing feeds, unresolved identity and old receipt', () => {
    for (const s of [
      { ...session(), officialFeed: { state: 'missing' as const, checkedAt: NOW } },
      { ...session(), stopChanges: { indices: [2], observedAt: NOW } },
      { ...session(), lock: { ...session().lock, status: 'needs_confirmation' as const } },
    ]) expect(observedDestinationArrival(ds, s, 2, NOW)).toBeUndefined();
    expect(observedDestinationArrival(ds, session(), 2, NOW + 180000)).toBeUndefined();
    const changed = structuredClone(ds); changed.stops.find(s => s.id === '2')!.terminal = 'PABT';
    const start = departuresOn(changed, { stopId: '1', date: '20261104' }).find(d => d.tripId === 'T1')!;
    const s = session({ stopCall: { stopId: '2', stopIndex: 1, status: 'stopped_at' } }); s.departure = start;
    expect(observedDestinationArrival(changed, s, 1, NOW)).toBeUndefined();
  });
  it('manual destination confirmation is explicitly rider sourced and never inferred from boarding or getting off', () => {
    let s = createBusSession(dep, NOW - 600000);
    s = reduceBusSession(s, { type: 'start_waiting', now: NOW - 500000 });
    s = reduceBusSession(s, { type: 'arrived', now: NOW - 400000 });
    expect(s.destinationArrival).toBeUndefined(); expect(reportedDestinationArrival(ds, s, 2, NOW)).toBeUndefined();
    s = reduceBusSession(s, { type: 'boarded', now: NOW - 300000 });
    expect(reportedDestinationArrival(ds, s, 2, NOW)).toMatchObject({ source: 'rider', at: NOW, stopId: '3' });
    expect(reduceBusSession(s, { type: 'end', now: NOW }).destinationArrival).toBeUndefined();
  });
});
describe('official stopped-at normalization', () => {
  const normalize = createNormalizer(ds);
  it('keeps explicit agreed selectors; an absent/default status or conflicting selector proves nothing', () => {
    const good = normalize(binaryFeed([{ id: 'v', vehicle: vehicle({ currentStatus: 1, stopId: '3', currentStopSequence: 3 }) }]), 'vehicles', NOW);
    expect(good.observations[0]?.stopCall).toEqual({ stopId: '3', stopIndex: 2, status: 'stopped_at' });
    for (const patch of [{ stopId: '3' }, { currentStatus: 2, stopId: '3' }, { currentStatus: 1 }, { currentStatus: 1, stopId: '3', currentStopSequence: 2 }])
      expect(normalize(binaryFeed([{ id: 'v', vehicle: vehicle(patch) }]), 'vehicles', NOW).observations[0]?.stopCall).toBeUndefined();
  });
  it('checks stop-call metadata against each observation’s own canonical trip', () => {
    const s = session(), value = { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, tripInstanceId: dep.tripInstanceId, receivedAt: NOW,
      vehicles: { state: 'ok' }, updates: { state: 'ok' }, observations: [s.lock.last], predictions: [], skippedStops: [] };
    expect(parseLiveSnapshot(value, ds, dep.tripId, dep.serviceDate, NOW).observations[0]?.stopCall?.stopId).toBe('3');
    value.observations[0] = { ...s.lock.last!, stopCall: { stopId: '2', stopIndex: 2, status: 'stopped_at' } };
    expect(() => parseLiveSnapshot(value, ds, dep.tripId, dep.serviceDate, NOW)).toThrow();
  });
});
describe('one minimal local arrival result', () => {
  it('survives ride completion/reload, expires, and dismissal cannot resurrect from a resumed lock', () => {
    const map = new Map<string, string>(), store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => { map.delete(k); } };
    const arrival = observedDestinationArrival(ds, session(), 2, NOW)!;
    saveLastArrival(store, { ...arrival, lat: 40 } as typeof arrival);
    expect(map.get(ARRIVAL_KEY)).not.toContain('lat'); expect(readLastArrival(store, NOW)).toEqual(arrival);
    saveLastArrival(store, undefined, NOW + 1000);
    expect(readLastArrival(store, NOW + 1000)).toBeUndefined(); expect(saveLastArrival(store, arrival, NOW + 2000)).toBe(false);
    expect(readLastArrival(store, NOW + 2000)).toBeUndefined();
    saveLastArrival(store, { ...arrival, at: NOW + 5000, recordedAt: NOW + 5000 });
    expect(readLastArrival(store, NOW + 5000)).toBeDefined();
    expect(readLastArrival(store, NOW + ARRIVAL_RETENTION_MS + 6000)).toBeUndefined();
    map.set(ARRIVAL_KEY, '{broken'); expect(() => readLastArrival(store, NOW)).not.toThrow();
    saveLastArrival(store, arrival, NOW); expect(readLastArrival(store, NOW)).toEqual(arrival);
    map.set(ARRIVAL_KEY, JSON.stringify({ clearedAt: NOW + 86400000 })); saveLastArrival(store, arrival, NOW);
    expect(readLastArrival(store, NOW)).toEqual(arrival);
  });
  it('a dismissed arrival saved while the clock ran ahead stays dismissed when the ride resumes (Codex review of #455)', () => {
    const map = new Map<string, string>(), store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => { map.delete(k); } };
    const base = observedDestinationArrival(ds, session(), 2, NOW)!;
    const ahead = { ...base, recordedAt: NOW + 5 * 60_000 };
    saveLastArrival(store, ahead, NOW + 5 * 60_000);
    saveLastArrival(store, undefined, NOW); // the rider dismisses it after the clock was corrected
    saveLastArrival(store, undefined, NOW + 1000); // a second dismissal keeps the first one's arrival
    expect(saveLastArrival(store, ahead, NOW + 6 * 60_000)).toBe(false);
    expect(readLastArrival(store, NOW + 6 * 60_000)).toBeUndefined();
    const next = { ...base, at: NOW + 7 * 60_000, recordedAt: NOW + 7 * 60_000 };
    expect(saveLastArrival(store, next, NOW + 7 * 60_000)).toBe(true);
    expect(readLastArrival(store, NOW + 7 * 60_000)).toEqual(next);
  });
  it('a dismissal stamped while the clock ran fast hides only that arrival, and an old dismissal without one still uses its time (Codex review of #455)', () => {
    const map = new Map<string, string>(), store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => { map.delete(k); } };
    const base = observedDestinationArrival(ds, session(), 2, NOW)!;
    saveLastArrival(store, base, NOW);
    saveLastArrival(store, undefined, NOW + 5 * 60_000); // dismissed with the phone 5 minutes fast
    const other = { ...base, at: NOW + 2 * 60_000, recordedAt: NOW + 2 * 60_000 };
    expect(saveLastArrival(store, other, NOW + 2 * 60_000)).toBe(true);
    expect(readLastArrival(store, NOW + 2 * 60_000)).toEqual(other);
    map.set(ARRIVAL_KEY, JSON.stringify({ clearedAt: NOW + 60_000 })); // an old dismissal saved before arrivals had keys
    expect(saveLastArrival(store, base, NOW + 2 * 60_000)).toBe(false);
  });
  it('dismissing in one tab keeps a different arrival another tab saved since, and still hides the one shown (Codex review of #455)', () => {
    const map = new Map<string, string>(), store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => { map.delete(k); } };
    const shown = observedDestinationArrival(ds, session(), 2, NOW)!;
    const newer = { ...shown, at: NOW + 9 * 60_000, recordedAt: NOW + 9 * 60_000 };
    saveLastArrival(store, newer, NOW + 9 * 60_000); // another tab saved a later arrival
    expect(saveLastArrival(store, undefined, NOW + 10 * 60_000, shown)).toBe(true); // this tab dismisses the older one it shows
    expect(readLastArrival(store, NOW + 10 * 60_000)).toEqual(newer);
    expect(saveLastArrival(store, undefined, NOW + 11 * 60_000, newer)).toBe(true);
    expect(readLastArrival(store, NOW + 11 * 60_000)).toBeUndefined();
    expect(saveLastArrival(store, newer, NOW + 12 * 60_000)).toBe(false); // the dismissed one stays hidden
    expect(saveLastArrival(store, shown, NOW + 12 * 60_000)).toBe(false); // and so does the one dismissed first, in the other tab
  });
  it('an arrival dismissed in a stale tab cannot come back over the newer one (Codex review of #455)', () => {
    const map = new Map<string, string>(), store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => { map.delete(k); } };
    const shown = observedDestinationArrival(ds, session(), 2, NOW)!;
    const newer = { ...shown, at: NOW + 9 * 60_000, recordedAt: NOW + 9 * 60_000 };
    saveLastArrival(store, newer, NOW + 9 * 60_000); // another tab saved a later arrival
    saveLastArrival(store, undefined, NOW + 10 * 60_000, shown); // this tab dismisses the one it still shows
    expect(saveLastArrival(store, shown, NOW + 11 * 60_000)).toBe(false); // a resumed ride holding it cannot bring it back
    expect(readLastArrival(store, NOW + 11 * 60_000)).toEqual(newer);
  });
  it('an arrival is not held back by receipt times saved ahead of the clock once they are pulled back (CodeRabbit review of #455)', () => {
    const ahead = NOW + 5 * 60_000, base = session();
    const s = { ...base, history: base.history.map(p => ({ ...p, receivedAt: ahead })), officialFeed: { ...base.officialFeed!, checkedAt: ahead } };
    expect(observedDestinationArrival(ds, s, 2, NOW)).toBeUndefined();
    const fixed = clampFutureStamps(s, NOW);
    expect(fixed.history.every(p => p.receivedAt <= NOW) && fixed.officialFeed!.checkedAt <= NOW).toBe(true);
    expect(observedDestinationArrival(ds, fixed, 2, NOW)).toMatchObject({ source: 'njt_stopped_at', vehicleId: 'bus-A' });
  });
  it('shows an arrival saved ahead of the app clock, and never deletes it for that (Codex reviews of #455)', () => {
    const map = new Map<string, string>(), store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => { map.delete(k); } };
    const arrival = observedDestinationArrival(ds, session(), 2, NOW)!;
    saveLastArrival(store, arrival, NOW);
    // A stale 5-minute correction on reload makes the arrival look 4 minutes ahead: it is still a past ride.
    expect(readLastArrival(store, arrival.recordedAt - 4 * 60_000)).toEqual(arrival);
    expect(map.has(ARRIVAL_KEY)).toBe(true);
    expect(readLastArrival(store, arrival.recordedAt + 60_000)).toEqual(arrival);
  });
});

describe('destination arrival boundaries', () => {
  it('accepts a rider confirmation at the last action time and refuses invalid destinations and earlier times', () => {
    const s = { ...session(), phase: 'onboard' as const, lastActionAt: NOW };
    expect(reportedDestinationArrival(ds, s, 2, NOW)).toMatchObject({ source: 'rider', at: NOW, vehicleId: 'bus-A' });
    expect(reportedDestinationArrival(ds, s, 1, NOW)).toBeUndefined();
    expect(reportedDestinationArrival(ds, s, 0, NOW)).toBeUndefined();
    expect(reportedDestinationArrival(ds, s, 99, NOW)).toBeUndefined();
    expect(reportedDestinationArrival(ds, s, 2, NOW - 1)).toBeUndefined();
    expect(reportedDestinationArrival(ds, s, 2, Infinity)).toBeUndefined();
    expect(reportedDestinationArrival({ ...ds, trips: [] }, s, 2, NOW)).toBeUndefined();
    const noDropOff = { ...s, departure: { ...s.departure, pattern: { ...s.departure.pattern, noDropOff: [2] } } };
    expect(reportedDestinationArrival(ds, noDropOff, 2, NOW)).toBeUndefined();
  });

  it.each(['needs_confirmation', 'cancelled', 'ended'] as const)('refuses a rider confirmation when the lock is %s', status => {
    const s = session();
    expect(reportedDestinationArrival(ds, { ...s, phase: 'onboard', lock: { ...s.lock, status } }, 2, NOW)).toBeUndefined();
  });

  it('records a rider-confirmed stop without inventing its unavailable scheduled arrival', () => {
    const schedule = { ...ds, trips: ds.trips.map(t => ({ ...t, arrivals: undefined })) };
    expect(reportedDestinationArrival(schedule, { ...session(), phase: 'onboard' }, 2, NOW)).toMatchObject({
      source: 'rider', at: NOW, stopId: '3',
    });
    expect(reportedDestinationArrival(schedule, { ...session(), phase: 'onboard' }, 2, NOW)).not.toHaveProperty('scheduledAt');
  });

  it('requires both fresh official timestamps, a fresh feed, and a fix no earlier than the lock', () => {
    const s = session();
    const record = { ...s.history[0]!, observedAt: NOW - 120_000, receivedAt: NOW - 120_000 };
    const fresh = {
      ...s, history: [record], lock: { ...s.lock, last: record, lockedAt: record.observedAt },
      officialFeed: { state: 'ok' as const, checkedAt: NOW - 120_000 },
    };
    expect(observedDestinationArrival(ds, fresh, 2, NOW)).toMatchObject({ at: record.observedAt });
    const oldFix = { ...record, observedAt: NOW - 120_001 };
    for (const invalid of [
      { ...fresh, officialFeed: undefined },
      { ...fresh, officialFeed: { ...fresh.officialFeed, checkedAt: NOW - 120_001 } },
      { ...fresh, history: [{ ...record, receivedAt: NOW - 120_001 }] },
      { ...fresh, history: [{ ...record, receivedAt: NOW + 1 }] },
      { ...fresh, history: [oldFix], lock: { ...fresh.lock, last: oldFix, lockedAt: oldFix.observedAt } },
      { ...fresh, lock: { ...fresh.lock, lockedAt: record.observedAt + 1 } },
      { ...fresh, lock: { ...fresh.lock, last: undefined } },
      { ...fresh, phase: 'left' as const },
      { ...fresh, phase: 'ended' as const },
    ]) expect(observedDestinationArrival(ds, invalid, 2, NOW)).toBeUndefined();
  });

  it('uses only official history for the locked trip, vehicle and observation time', () => {
    const s = session();
    const record = s.history[0]!;
    for (const patched of [
      { ...record, source: 'demo' as const },
      { ...record, tripInstanceId: 'T1@20261105' as const },
      { ...record, vehicleId: 'bus-B' },
      { ...record, observedAt: record.observedAt - 1 },
    ]) expect(observedDestinationArrival(ds, { ...s, history: [patched] }, 2, NOW)).toBeUndefined();
    const earlierReceipt = { ...record, receivedAt: NOW - 120_001 };
    expect(observedDestinationArrival(ds, { ...s, history: [earlierReceipt, record] }, 2, NOW))
      .toMatchObject({ at: record.observedAt, vehicleId: 'bus-A' });
  });

  it('requires STOPPED_AT at the exact stop with known coordinates and within 60 metres', () => {
    for (const stopCall of [
      { stopId: '3', stopIndex: 1, status: 'stopped_at' },
      { stopId: '2', stopIndex: 2, status: 'stopped_at' },
      { stopId: '3', stopIndex: 2, status: 'in_transit_to' },
    ]) expect(observedDestinationArrival(ds, session({ stopCall }), 2, NOW)).toBeUndefined();
    for (const missing of [{ lat: undefined }, { lon: undefined }]) {
      const schedule = { ...ds, stops: ds.stops.map(p => p.id === '3' ? { ...p, ...missing } : p) };
      expect(observedDestinationArrival(schedule, session(), 2, NOW)).toBeUndefined();
    }
    // An equatorial meridian offset on the 6,371 km sphere gives known distances.
    const equator = { ...ds, stops: ds.stops.map(p => p.id === '3' ? { ...p, lat: 0, lon: -74 } : p) };
    const latitude = (metres: number) => (metres * 180) / (6_371_000 * Math.PI);
    expect(observedDestinationArrival(equator, session({ lat: latitude(60), lon: -74 }), 2, NOW))
      .toMatchObject({ source: 'njt_stopped_at', stopId: '3' });
    expect(observedDestinationArrival(equator, session({ lat: latitude(60.01), lon: -74 }), 2, NOW)).toBeUndefined();
  });

  it('records only the selected GPS pass supported by the locked vehicle’s current evidence', () => {
    const s = session();
    const observedAt = s.lock.last!.observedAt;
    const gpsPass = { vehicleId: 'bus-A', reached: 2, at: s.lock.lockedAt, observedAt, carry: [observedAt, 2, 2] as [number, number, number] };
    expect(gpsDestinationArrival(ds, { ...s, gpsPass }, 2, NOW)).toMatchObject({
      at: s.lock.lockedAt, source: 'gps_estimate', stopId: '3', vehicleId: 'bus-A',
    });
    for (const invalid of [
      { vehicleId: 'bus-B' }, { reached: 3 }, { at: s.lock.lockedAt - 1 },
      { observedAt: observedAt + 1 }, { observedAt: NOW - 120_001 },
    ]) expect(gpsDestinationArrival(ds, { ...s, gpsPass: { ...gpsPass, ...invalid } }, 2, NOW)).toBeUndefined();
    expect(gpsDestinationArrival(ds, { ...s, gpsPass: { ...gpsPass, reached: 99 } }, 99, NOW)).toBeUndefined();
  });
});

describe('validating saved destination arrivals', () => {
  const arrival = () => ({ ...observedDestinationArrival(ds, session(), 2, NOW)!, source: 'rider' as const, vehicleId: undefined });

  it.each([null, 4, 'arrival', undefined])('rejects a saved arrival that is not an object (%s)', value => {
    expect(validDestinationArrival(value)).toBe(false);
  });

  it('rejects a callable value with arrival fields', () => {
    expect(validDestinationArrival(Object.assign(() => undefined, arrival()))).toBe(false);
  });

  it.each([
    { tripInstanceId: 1 }, { tripInstanceId: 'T1@20261104@extra' }, { tripInstanceId: '@20261104' }, { tripInstanceId: 'T1@20260230' },
    { stopId: '' }, { destination: '   ' }, { route: '165\u0000' }, { route: 'a'.repeat(301) },
    { stopIndex: 0 }, { stopIndex: 5000 }, { stopIndex: 1.5 },
    { source: '' }, { source: 'gps_estimate' }, { source: 'njt_stopped_at' },
    { scheduledAt: 0 }, { scheduledAt: '2026-11-04' }, { scheduledAt: 1.5 }, { scheduledAt: 8_640_000_000_000_001 },
    { recordedAt: NOW - 16_000 }, { at: 0 }, { vehicleId: ' ' }, { vehicleId: 0 },
  ])('rejects a saved arrival with invalid fields %j', field => {
    expect(validDestinationArrival({ ...arrival(), ...field })).toBe(false);
  });

  it('accepts the inclusive text and time limits and rider arrivals without a vehicle', () => {
    const full = { ...arrival(), destination: 'a'.repeat(300), stopIndex: 4999, at: 1, recordedAt: 1, scheduledAt: undefined };
    expect(validDestinationArrival(full)).toBe(true);
    expect(validDestinationArrival({ ...full, source: 'gps_estimate', vehicleId: 'bus-A' })).toBe(true);
  });

  it('keeps the result through exactly seven days and discards expired or corrupt results', () => {
    const a = arrival();
    const store = { getItem: vi.fn(() => JSON.stringify(a)), removeItem: vi.fn(), setItem: vi.fn() };
    expect(readLastArrival(store, NOW + 604_800_000)).toEqual(a);
    expect(store.removeItem).not.toHaveBeenCalled();
    expect(readLastArrival(store, NOW + 604_800_001)).toBeUndefined();
    expect(store.removeItem).toHaveBeenCalledWith('arriba.arrival.v1');
    store.getItem.mockReturnValueOnce('null');
    expect(readLastArrival(store, NOW)).toBeUndefined();
    expect(store.removeItem).toHaveBeenCalledTimes(2);
    store.getItem.mockReturnValueOnce(JSON.stringify({ clearedAt: NOW }));
    expect(readLastArrival(store, NOW)).toBeUndefined();
    expect(store.removeItem).toHaveBeenCalledTimes(2);
  });

  it('accepts unavailable storage and preserves named and legacy dismissals', () => {
    const a = arrival();
    expect(readLastArrival(undefined, NOW)).toBeUndefined();
    expect(saveLastArrival(undefined, a, NOW)).toBe(true);
    expect(saveLastArrival(undefined, undefined, NOW)).toBe(true);
    expect(saveLastArrival(undefined, { ...a, stopIndex: 0 }, NOW)).toBe(false);

    let stored: string | null = null;
    const store = {
      getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; }, removeItem: () => { stored = null; },
    };
    // The saved key must survive even though the corrected clock is earlier than the old arrival.
    stored = JSON.stringify({ clearedAt: NOW, dismissed: `${a.tripInstanceId}/${a.stopId}/${a.at}` });
    expect(saveLastArrival(store, undefined, NOW - 1)).toBe(true);
    expect(saveLastArrival(store, a, NOW + 2)).toBe(false);

    stored = JSON.stringify({ clearedAt: NOW, dismissed: [
      `${a.tripInstanceId}/${a.stopId}/${a.at}`, ...Array.from({ length: 10 }, (_, i) => i),
    ] });
    expect(saveLastArrival(store, undefined, NOW + 1)).toBe(true);
    expect(saveLastArrival(store, a, NOW + 2)).toBe(false);

    stored = JSON.stringify({ clearedAt: NOW });
    expect(saveLastArrival(store, a, NOW)).toBe(false);
    expect(saveLastArrival(store, { ...a, recordedAt: NOW - 1 }, NOW)).toBe(false);
    expect(saveLastArrival(store, { ...a, recordedAt: NOW + 1 }, NOW + 1)).toBe(true);
  });
});

it('rejects exact automatic arrivals at a New York terminal staging stop', () => {
  const stage = ds.stops.find(p => p.id === '2')!;
  const schedule = { ...ds, stops: ds.stops.map(p => p.id === '2' ? { ...p, terminal: 'PABT' as const } : p) };
  const departure = departuresOn(schedule, { stopId: '1', date: '20261104' }).find(d => d.tripId === 'T1')!;
  const s = {
    ...session({ lat: stage.lat, lon: stage.lon, stopCall: { stopId: '2', stopIndex: 1, status: 'stopped_at' } }),
    departure,
  };
  expect(observedDestinationArrival(schedule, s, 1, NOW)).toBeUndefined();
  expect(observedDestinationArrival(ds, s, 1, NOW)).toMatchObject({ stopId: '2', source: 'njt_stopped_at' });
});

it('keeps recent dismissal keys when saving more arrivals and forgets only the oldest beyond ten', () => {
  let stored: string | null = null;
  const store = {
    getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; }, removeItem: () => { stored = null; },
  };
  const arrival = observedDestinationArrival(ds, session(), 2, NOW)!;
  const arrivals = Array.from({ length: 11 }, (_, i) => ({ ...arrival, at: NOW + i, recordedAt: NOW + i }));
  expect(saveLastArrival(store, undefined, NOW)).toBe(true);
  expect(saveLastArrival(store, arrivals[0]!, NOW + 1)).toBe(false);
  for (const a of arrivals) {
    expect(saveLastArrival(store, undefined, a.recordedAt, a)).toBe(true);
  }
  expect(saveLastArrival(store, undefined, NOW + 11)).toBe(true);
  expect(saveLastArrival(store, arrivals[1]!, NOW + 11)).toBe(false);
  expect(saveLastArrival(store, arrivals[0]!, NOW + 12)).toBe(true);
  expect(saveLastArrival(store, arrivals[1]!, NOW + 13)).toBe(false);
  expect(readLastArrival(store, NOW + 13)).toEqual(arrivals[0]);
});
