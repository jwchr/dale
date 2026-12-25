import { describe, expect, it, vi } from 'vitest';
import { fitSaved, NORMALIZED_MAX_BYTES, packPredictions, unpackPredictions, type NormalizedFeed, type NormalizedUpdate } from '../../worker/normalize';

const NOW = Date.parse('2026-12-03T16:20:00Z');
// Made-up trips with full stop lists, like the 31-line feed of Dec 3, 2026 that went over the limit.
const trip = (n: number, offsetMin: number, cancelled = false): NormalizedUpdate => ({ tripInstanceId: `trip-${n}:20261203`, observedAt: NOW - 20_000, cancelled,
  predictions: cancelled ? [] : Array.from({ length: 100 }, (_, i) => ({ stopIndex: i, at: NOW + (offsetMin + i) * 60_000, observedAt: NOW - 20_000, kind: 'departure' as const })), skippedStops: [] });
const feed = (updates: NormalizedUpdate[]): NormalizedFeed => ({ unresolvedDateTrips: [], diagnostics: { entities: updates.length, knownTrips: updates.length, corridorRoutes: 31, missingServiceDates: 0, missingObservationTimes: 0 },
  feed: { state: 'ok', timestamp: NOW - 10_000 }, observations: [], updates });
const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

describe('a prediction feed over the saved-state limit', () => {
  it('keeps the trips nearest to now instead of dropping every prediction', () => {
    const updates = [...Array.from({ length: 150 }, (_, n) => trip(n, 120 + n)), trip(999, 2), trip(998, 400, true)];
    const big = feed(updates);
    expect(size(big)).toBeGreaterThan(NORMALIZED_MAX_BYTES);
    const fit = fitSaved(big, NOW)!;
    expect(fit.feed.state).toBe('ok');
    expect(size(fit)).toBeLessThanOrEqual(NORMALIZED_MAX_BYTES);
    const kept = new Set(fit.updates.map(u => u.tripInstanceId));
    expect(kept.has('trip-999:20261203')).toBe(true); // the bus arriving in 2 minutes
    expect(kept.has('trip-998:20261203')).toBe(true); // a cancellation is never left out
    expect(kept.has('trip-149:20261203')).toBe(false); // the farthest trip goes first
    expect(fit.diagnostics!.trimmedUpdates).toBe(updates.length - fit.updates.length);
    expect(fit.diagnostics!.trimmedUpdates).toBeGreaterThan(0);
  });
  it('keeps or leaves out both reports of one trip together, so a conflict never looks certain', () => {
    const far = { ...trip(500, 600), tripInstanceId: 'trip-700:20261203' }; // a second, conflicting report for a cancelled trip
    const updates = [...Array.from({ length: 150 }, (_, n) => trip(n, 120 + n)), trip(700, 400, true), far];
    const fit = fitSaved(feed(updates), NOW)!;
    expect(fit.updates.filter(u => u.tripInstanceId === 'trip-700:20261203')).toHaveLength(2);
  });
  it('leaves a feed under the limit untouched', () => {
    const small = feed([trip(1, 5)]);
    expect(fitSaved(small, NOW)).toBe(small);
  });
  it('never trims a vehicle feed', () => {
    const big = { ...feed([]), presence: [], observations: Array.from({ length: 6000 }, (_, i) => ({ vehicleId: `bus-${i}`, tripInstanceId: `t-${i}:20261203`, observedAt: NOW, lat: 40.8, lon: -74.0, padding: 'x'.repeat(100) })) } as unknown as NormalizedFeed;
    expect(size(big)).toBeGreaterThan(NORMALIZED_MAX_BYTES);
    expect(fitSaved(big, NOW)).toBeUndefined();
  });
});

it('accounts for UTF-8 and separators at the exact cap without serializing the whole feed', () => {
  const payload = feed([]), prefix = 'ñ'.repeat(1000);
  payload.unresolvedDateTrips = [prefix];
  payload.unresolvedDateTrips[0] += 'x'.repeat(NORMALIZED_MAX_BYTES - size(payload));
  expect(size(payload)).toBe(NORMALIZED_MAX_BYTES);
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    expect(fitSaved(payload, NOW)).toBe(payload);
    expect(stringify.mock.calls.some(([value]) => value === payload)).toBe(false);
    payload.unresolvedDateTrips[0] += 'x';
    expect(fitSaved(payload, NOW)).toBeUndefined();
  } finally { stringify.mockRestore(); }
});

describe('predictions as saved', () => {
  // Sized like the Dec 23, 2026 rush hour: 521 buses, an arrival and a departure at each stop still ahead (10 to 65, about 37 on average).
  const rush = (buses: number) => feed(Array.from({ length: buses }, (_, n) => ({ ...trip(n, n % 90), predictions: Array.from({ length: 10 + n % 56 }, (_, i) =>
    (['arrival', 'departure'] as const).map(kind => ({ stopIndex: i, at: NOW + (n % 90 + i) * 60_000 + (kind === 'arrival' ? 0 : 1000), observedAt: NOW - 20_000, kind }))).flat() })));
  it('keep every bus of a rush hour under the limit, and come back exactly', () => {
    const all = rush(521), saved = packPredictions(all, NOW);
    expect(size(all)).toBeGreaterThan(3 * NORMALIZED_MAX_BYTES);
    expect(size(saved)).toBeLessThanOrEqual(NORMALIZED_MAX_BYTES);
    expect(saved.diagnostics!.trimmedUpdates).toBeUndefined();
    // Saved state is copied to storage and back; a restarted server reads that copy.
    expect(unpackPredictions(structuredClone(saved)).updates).toEqual(all.updates);
  });
  it('still keep the nearest buses and count the rest past the limit', () => {
    const all = rush(1600), saved = packPredictions(all, NOW);
    expect(size(saved)).toBeLessThanOrEqual(NORMALIZED_MAX_BYTES);
    expect(saved.diagnostics!.trimmedUpdates).toBe(1600 - saved.updates.length);
    expect(saved.updates.length).toBeGreaterThan(521);
    expect(saved.updates.some(u => u.tripInstanceId === 'trip-0:20261203')).toBe(true);
    expect(saved.updates.some(u => u.tripInstanceId === 'trip-89:20261203')).toBe(false);
  });
  it('come back exactly when the report time is this server\'s clock, or a time is not a whole second', () => {
    const odd = feed([{ ...trip(1, 5), observedAt: NOW + 417 }, { ...trip(2, 5), predictions: [{ stopIndex: 3, at: NOW + 1500, observedAt: NOW - 20_000, kind: 'arrival' }] }]);
    odd.updates[0]!.predictions.forEach(p => { p.observedAt = NOW + 417; });
    const saved = packPredictions(odd, NOW);
    expect(saved.updates.map(u => u.predictions.length)).toEqual([0, 1]); // the part-second one is saved as it is
    expect(unpackPredictions(structuredClone(saved)).updates).toEqual(odd.updates);
  });
  it('read as no current prediction, never an error, in an older server version', () => {
    expect(packPredictions(feed([trip(1, 5)]), NOW).updates[0]).toMatchObject({ predictions: [], cancelled: false, skippedStops: [] });
  });
  it('read a state saved before packing as it is', () => {
    const old = feed([trip(1, 5), trip(2, 9, true)]);
    expect(unpackPredictions(old).updates).toEqual(old.updates);
  });
});
