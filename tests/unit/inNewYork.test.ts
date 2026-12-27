import { describe, expect, it } from 'vitest';
import { homeboundReversed, inNewYork } from '../../src/domain/inNewYork';
import { liveDataset } from '../helpers/liveBus';

describe('inNewYork (D97)', () => {
  it('says yes on the New York side only', () => {
    // Public places: Port Authority, Pier 79, Fort Washington Park, Inwood, Battery, Downtown Brooklyn, Flushing.
    for (const [lat, lon] of [[40.7570, -73.9903], [40.7602, -74.0035], [40.8500, -73.9465], [40.8670, -73.9270], [40.7033, -74.0165], [40.6925, -73.9900], [40.7597, -73.8300]] as const)
      expect(inNewYork(lat, lon, 50), `${lat},${lon}`).toBe(true);
    // Hoboken Terminal, Port Imperial, Weehawken helix, Edgewater, Fort Lee, Alpine, Liberty State Park, Hackensack.
    for (const [lat, lon] of [[40.7349, -74.0277], [40.7760, -74.0113], [40.7650, -74.0200], [40.8270, -73.9750], [40.8509, -73.9701], [40.9110, -73.9250], [40.7050, -74.0500], [40.8859, -74.0435]] as const)
      expect(inNewYork(lat, lon, 50), `${lat},${lon}`).toBe(false);
  });
  it('gives no answer over the river, for a rough fix, or outside the area it knows', () => {
    expect(inNewYork(40.7602, -74.0090, 800)).toBe(false);
    // About 105 m straight across from the slanted border, but only about 93 m from its nearest point.
    expect(inNewYork(40.7800, -73.996375, 100)).toBe(false);
    expect(inNewYork(40.7800, -73.996375, 70)).toBe(true);
    expect(inNewYork(40.7570, -73.9903, 5000)).toBe(false);
    expect(inNewYork(41.0400, -73.8600, 20)).toBe(false);
    expect(inNewYork(40.60, -73.95, 20)).toBe(false);
    expect(inNewYork(Number.NaN, -73.99, 20)).toBe(false);
    expect(inNewYork(51.5, 0, 20)).toBe(false);
  });
  it('turns a trip toward home only when exactly one end is in New York', () => {
    const ds = structuredClone(liveDataset);
    const [from, to] = [ds.stops[0]!, ds.stops[ds.stops.length - 1]!];
    for (const s of ds.stops) delete s.terminal;
    const fav = { id: 'f', label: 'x', fromStopId: from.id, toStopId: to.id, routeIds: [], returnStops: { fromStopId: to.id, toStopId: from.id } };
    expect(homeboundReversed(ds, fav)).toBeUndefined();
    to.terminal = 'PABT';
    expect(homeboundReversed(ds, fav)).toBe(true);
    from.terminal = 'PABT';
    expect(homeboundReversed(ds, fav)).toBeUndefined();
    delete to.terminal;
    expect(homeboundReversed(ds, fav)).toBe(false);
  });
});
