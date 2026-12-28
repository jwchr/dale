import { describe, expect, it } from 'vitest';
import { nextExpress as pick, upcomingExpresses } from '../../src/domain/nextExpress';
import { upcomingRequests } from '../../src/domain/upcoming';
import type { DepartureEvidence } from '../../src/domain/liveDepartures';
import { nextDepartures } from '../../src/domain/schedule';
import { localYmd, zonedWallTime } from '../../src/domain/time';
import type { Dataset, Departure } from '../../src/domain/types';
import { expressDataset } from '../helpers/express';
const now = zonedWallTime(2026, 11, 4, 7, 0, 'America/New_York');
const query = { stopId: 'D1', toStopId: 'PABT', routeIds: [] as string[] };
type Query = Parameters<typeof upcomingExpresses>[1];
const nextExpress = (ds: Dataset, q: Query, shown: Departure[], at: number, walk = 0, evidence?: (d: Departure) => DepartureEvidence | undefined) =>
  pick(upcomingExpresses(ds, q, at, walk), shown, at, walk, evidence);
const rows = (ds = expressDataset()) => nextDepartures(ds, query, now, 3);
describe('compact next express', () => {
  it('finds the next scheduled 165T beyond the displayed locals without changing them', () => {
    const ds = expressDataset(), shown = rows(ds);
    expect(nextExpress(ds, query, shown, now)?.tripId).toBe('express');
    expect(shown.map((d) => d.tripId)).toEqual(['local-0', 'local-1', 'local-2']);
    // The search must not be limited to the main card\'s 40 local options.
    ds.trips.push(...Array.from({ length: 45 }, (_, i) => ({ ...ds.trips[0]!, id: 'extra-' + i, times: ds.trips[0]!.times.map((t) => t + i) })));
    expect(nextExpress(ds, query, rows(ds), now)?.tripId).toBe('express');
  });
  it('stays out of the way while a listed bus is an express, and with an empty list', () => {
    const ds = expressDataset(), shown = rows(ds), express = nextExpress(ds, query, shown, now)!;
    expect(nextExpress(ds, query, [shown[0]!, shown[1]!, express], now)).toBeUndefined();
    expect(nextExpress(ds, query, [], now)).toBeUndefined();
  });
  // Jeff, Dec 28, 2026: "If all the buses that are displayed when we open the app are local". It used to want exactly three plain 165s.
  it('shows under one or two locals, and under locals of other lines', () => {
    const ds = expressDataset(), shown = rows(ds);
    expect(nextExpress(ds, query, shown.slice(0, 1), now)?.tripId).toBe('express');
    expect(nextExpress(ds, query, shown.slice(0, 2), now)?.tripId).toBe('express');
    expect(nextExpress(ds, query, [shown[0]!, { ...shown[1]!, route: { ...shown[1]!.route, shortName: '163' } }], now)?.tripId).toBe('express');
  });
  it('counts every express of a saved line, by the bus sign, and no express of a line that was not saved', () => {
    const ds = expressDataset();
    // A trip saved with the 165 alone still hears about the 165T, 165P or 165R from the same stop.
    expect(nextExpress(ds, { ...query, routeIds: ['R165'] }, rows(ds), now)?.tripId).toBe('express');
    const own = expressDataset(); own.routes.find(r => r.id === 'R165T')!.shortName = '165R'; own.patterns.find(p => p.id === 'X0')!.headsign = '165R NEW YORK  RT 4 EXPRESS';
    expect(nextExpress(own, { ...query, routeIds: ['R165'] }, rows(own), now)?.tripId).toBe('express');
    own.patterns.find(p => p.id === 'X0')!.headsign = '165R NEW YORK VIA EXPOSITION BLVD';
    expect(nextExpress(own, query, rows(own), now)).toBeUndefined();
    own.patterns.find(p => p.id === 'X0')!.headsign = '144 NEW YORK EXP'; own.routes.find(r => r.id === 'R165T')!.shortName = '144';
    expect(nextExpress(own, { ...query, routeIds: ['R165'] }, rows(own), now)).toBeUndefined();
  });
  it('skips an express NJ Transit cancelled or that has passed, and still names one when the listed express is cancelled', () => {
    const ds = expressDataset(), shown = rows(ds);
    ds.trips.push({ ...ds.trips[3]!, id: 'later-express', times: ds.trips[3]!.times.map((t) => t + 1800) });
    for (const kind of ['cancelled', 'passed', 'boarding-skipped', 'destination-skipped'] as const) {
      const says = (d: Departure): DepartureEvidence | undefined => d.tripId === 'express' ? { kind } : undefined;
      expect(nextExpress(ds, query, shown, now, 0, says)?.tripId).toBe('later-express');
      expect(nextExpress(ds, query, [shown[0]!, upcomingExpresses(ds, query, now)[0]!], now, 0, says)?.tripId).toBe('later-express');
    }
  });
  it('names the express that comes first by live time, when a late one falls behind the next', () => {
    const ds = expressDataset(), shown = rows(ds);
    ds.trips.push({ ...ds.trips[3]!, id: 'later-express', times: ds.trips[3]!.times.map((t) => t + 600) });
    const due = upcomingExpresses(ds, query, now)[0]!.departs;
    const late = (min: number) => (d: Departure): DepartureEvidence | undefined => d.tripId === 'express'
      ? { kind: 'live', boarding: { stopIndex: d.stopIndex, at: due + min * 60_000, observedAt: now, kind: 'departure' } } : undefined;
    expect(nextExpress(ds, query, shown, now, 0, late(5))?.tripId).toBe('express');
    expect(nextExpress(ds, query, shown, now, 0, late(30))?.tripId).toBe('later-express');
  });
  it('keeps an express due a minute ago while NJ Transit has it running late, for a trip saved with the locals alone', () => {
    const ds = expressDataset(), locals = { ...query, routeIds: ['R165'] }, shown = rows(ds);
    const due = upcomingExpresses(ds, locals, now)[0]!.departs, at = due + 60_000;
    const live = (min: number) => (d: Departure): DepartureEvidence | undefined => d.tripId === 'express' && d.departs === due
      ? { kind: 'live', boarding: { stopIndex: d.stopIndex, at: due + min * 60_000, observedAt: at, kind: 'departure' } } : undefined;
    expect(nextExpress(ds, locals, shown, at, 0, live(10))?.departs).toBe(due);
    // It has to be reachable by its live time, and with no live time it is gone.
    expect(nextExpress(ds, locals, shown, at, 20, live(10))?.departs).toBeGreaterThan(due);
    expect(nextExpress(ds, locals, shown, at)?.departs).toBeGreaterThan(due);
    const asked = upcomingRequests(ds, [{ leg: { toStopId: 'PABT' }, set: { ahead: [], candidates: [], expresses: upcomingExpresses(ds, locals, at) } }], at);
    expect(asked.map(r => r.tripId)).toEqual(['express']);
    // At most the last four, two hours back.
    ds.trips.push(...Array.from({ length: 20 }, (_, i) => ({ ...ds.trips[3]!, id: 'gone-' + i, times: ds.trips[3]!.times.map((t) => t - (i + 1) * 600) })));
    expect(upcomingExpresses(ds, locals, at).filter(d => d.departs < at).map(d => d.tripId)).toEqual(['gone-2', 'gone-1', 'gone-0', 'express']);
    expect(upcomingExpresses(ds, locals, due + 3 * 3600_000).some(d => d.departs <= due)).toBe(false);
  });
  it('asks NJ Transit about an express due within two hours, after the listed buses, once', () => {
    const ds = expressDataset(), shown = rows(ds), expresses = upcomingExpresses(ds, query, now);
    const ids = (candidates: Departure[], at: number) => upcomingRequests(ds, [{ leg: { toStopId: 'PABT' }, set: { ahead: candidates, candidates, expresses } }], at).map(r => r.tripId);
    // The later expresses are on other days.
    expect(ids(shown, now)).toEqual(['local-0', 'local-1', 'local-2', 'express']);
    expect(ids([...shown, expresses[0]!], now)).toEqual(['local-0', 'local-1', 'local-2', 'express']);
    expect(ids(shown, now - 3 * 3600_000)).not.toContain('express');
  });
  it('requires the express to serve the actual selected boarding and destination stops', () => {
    const ds = expressDataset();
    expect(nextExpress(ds, { ...query, stopId: 'D3' }, rows(ds), now)).toBeUndefined();
    expect(nextExpress(ds, { ...query, toStopId: 'D4' }, rows(ds), now)).toBeUndefined();
  });
  it.each(['noPickup', 'noDropOff'] as const)('respects %s restrictions', (key) => {
    const ds = expressDataset(); ds.patterns.find((p) => p.id === 'X0')![key] = [key === 'noPickup' ? 0 : 2];
    expect(nextExpress(ds, query, rows(ds), now)).toBeUndefined();
  });
  it('skips departed and unreachable expresses using the rider\'s existing walking time', () => {
    const ds = expressDataset();
    ds.trips.push({ ...ds.trips[3]!, id: 'later-express', times: ds.trips[3]!.times.map((t) => t + 1800) });
    const later = nextExpress(ds, query, rows(ds), now + 40 * 60_000 + 1);
    expect(later?.tripId).toBe('later-express');
    expect(nextExpress(ds, query, rows(ds), now, 41)?.tripId).toBe('later-express');
    // Many earlier expresses the rider cannot reach never use up the search.
    ds.trips.push(...Array.from({ length: 6 }, (_, i) => ({ ...ds.trips[3]!, id: 'too-soon-' + i, times: ds.trips[3]!.times.map((t) => t - i * 60) })));
    expect(nextExpress(ds, query, rows(ds), now, 41)?.tripId).toBe('later-express');
  });
  it('keeps the previous service date on after-midnight trips', () => {
    const ds = expressDataset(); ds.trips.forEach((t) => { t.times = t.times.map((s) => s + 17 * 3600); });
    const midnight = zonedWallTime(2026, 11, 5, 0, 0, ds.meta.timezone);
    const shown = nextDepartures(ds, query, midnight, 3), dep = nextExpress(ds, query, shown, midnight)!;
    expect(dep.serviceDate).toBe('20261104'); expect(localYmd(dep.departs, ds.meta.timezone)).toBe('20261105');
  });
  it('honors express calendar exceptions and reports no result when its calendar has expired', () => {
    const ds = expressDataset(); ds.calendars.EXP = { ...structuredClone(ds.calendars.WKDY!), removed: ['20261104'] }; ds.trips[3]!.serviceId = 'EXP';
    expect(nextExpress(ds, query, rows(ds), now)?.serviceDate).toBe('20261105');
    ds.calendars.EXP.end = '20261103';
    expect(nextExpress(ds, query, rows(ds), now)).toBeUndefined();
  });
});
