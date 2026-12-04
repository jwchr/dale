import { describe, expect, it } from 'vitest';
import { cityBoardingStops, cityDestinationStops, cityStopGroups, stopCity, changeFavoriteStops, matchesOtherWay, stopBounds } from '../../src/domain/cityStops';
import { demoDataset } from '../../src/data/demo';
import { cityDataset } from '../helpers/cityStops';
import type { Favorite } from '../../src/domain/favorites';

describe('source-qualified city selection', () => {
  it('uses verified cities, confirmed terminal geography, or an authorized printed town prefix only', () => {
    const ds = cityDataset(), stop = ds.stops[0]!;
    expect(stopCity(ds, stop)).toBe('Fort Lee');
    ds.meta.stopCities!.state = 'unavailable';
    expect(stopCity(ds, stop)).toBe('');
    expect(stopCity(ds, ds.stops.find(s => s.id === '3')!)).toBe('New York');
    stop.name = 'Hackensack (to New York) - State Street';
    expect(stopCity(ds, stop)).toBe('');
    ds.meta.transcribed = { issued: '20261001', documentId: 'owner supplied' };
    expect(stopCity(ds, stop)).toBe('Hackensack');
    ds.meta.stopCities!.state = 'verified'; delete stop.city;
    expect(stopCity(ds, stop)).toBe('Hackensack');
  });
  it('sorts cities alphabetically, keeps unknown separate and does not mutate source order', () => {
    const ds = cityDataset(), before = structuredClone(ds.stops);
    expect(cityStopGroups(ds, ds.stops, 'es').map(g => g.city)).toEqual(['Fort Lee', 'Hackensack', 'New York', '']);
    expect(ds.stops).toEqual(before);
    ds.stops.push({ id: 'ny-local', name: 'Alphabetically earlier street', city: 'New York' });
    expect(cityStopGroups(ds, ds.stops, 'en').find(g => g.city === 'New York')!.stops[0]!.terminal).toBe('PABT');
  });
  it('filters boardings/destinations by routes and actual pickup/drop-off permissions', () => {
    const ds = cityDataset(), p = ds.patterns.find(p => p.stopIds.includes('2'))!;
    ds.patterns = [p];
    expect(cityBoardingStops(ds, [p.routeId]).map(s => s.id)).toEqual(['1', '2']);
    expect(cityBoardingStops(ds, ['missing'])).toEqual([]);
    p.noPickup = [1];
    expect(cityBoardingStops(ds, []).map(s => s.id)).toEqual(['1']);
    expect(cityDestinationStops(ds, '2', [])).toEqual([]);
    p.noPickup = []; p.noDropOff = [2];
    expect(cityDestinationStops(ds, '2', [])).toEqual([]);
    expect(cityDestinationStops(ds, '1', ['missing'])).toEqual([]);
  });
  it('retains explicit wrong-side choices without silently correcting the boarding stop', () => {
    const ds = cityDataset();
    expect(cityDestinationStops(ds, '5', []).map(s => s.id)).toContain('3');
    const favorite: Favorite = { id: 'a', label: 'Custom commute', fromStopId: '5', toStopId: '1', routeIds: [] };
    expect(changeFavoriteStops(ds, favorite, '5', '3', false)).toBeUndefined();
    expect(changeFavoriteStops(ds, favorite, '2', '3', false)?.fromStopId).toBe('2');
  });
  it('preserves favorite identity, custom labels, route filters and walking plans; reverse swaps directional plans', () => {
    const ds = cityDataset(), route = ds.patterns.find(p => p.stopIds.includes('2'))!.routeId;
    const f: Favorite = { id: 'home', label: 'My commute', fromStopId: '2', toStopId: '3', routeIds: [route], leave: { out: { walkMin: 7, cushionMin: 2 }, back: { walkMin: 3, cushionMin: 1, arriveBy: '18:00' } } };
    const original = structuredClone(f);
    expect(changeFavoriteStops(ds, f, '1', '3', false)).toEqual({ ...f, fromStopId: '1' });
    expect(changeFavoriteStops(ds, f, '3', '5', true)).toEqual({ ...f, fromStopId: '3', toStopId: '5', leave: { out: f.leave!.back, back: f.leave!.out } });
    expect(f).toEqual(original);
    expect(changeFavoriteStops(ds, { ...f, leave: { out: f.leave!.out } }, '3', '5', true)?.leave).toEqual({ back: f.leave!.out });
    expect(changeFavoriteStops(ds, { ...f, label: `${ds.stops[1]!.name} → ${ds.stops[2]!.name}` }, '1', '3', false)?.label).toBe('Bridge Plaza → PORT AUTHORITY BUS TERMINAL');
    expect(changeFavoriteStops(ds, f, 'absent', '3', false)).toBeUndefined();
    expect(changeFavoriteStops(ds, { ...f, routeIds: ['missing'] }, '1', '3', false)).toBeUndefined();
  });
});

// Jeff, Dec 4: Find a stop splits stops by which way the rider is going.
describe('stopBounds', () => {
  const sorted = (m: Map<string, Set<string>>, id: string) => [...(m.get(id) ?? [])].sort();
  it('marks a stop New York bound only when a later stop on the same bus is in New York', () => {
    const ds = cityDataset(), outward = ds.patterns.find(p => p.id !== 'return')!;
    const bounds = stopBounds(ds);
    const beforeNy = outward.stopIds.slice(0, outward.stopIds.indexOf('3'));
    expect(beforeNy.length).toBeGreaterThan(0);
    for (const id of beforeNy) expect(sorted(bounds, id)).toContain('ny');
    // The return bus boards in New York and heads back to New Jersey.
    expect(sorted(bounds, '5')).toEqual(['nj']);
    expect(sorted(bounds, '3')).toEqual(['nj']);
  });
  it('gives a stop both ways when buses board there in both directions, and never a stop with no boarding', () => {
    const ds = cityDataset();
    expect(sorted(stopBounds(ds), '1')).toEqual(['ny']);
    // A local bus boarding at Bridge Plaza that stays in New Jersey adds the other way.
    const ret = ds.patterns.find(p => p.id === 'return')!;
    ds.patterns.push({ ...ret, id: 'local', stopIds: ['1', '5'], stopSequences: [1, 2] });
    const bounds = stopBounds(ds);
    expect(sorted(bounds, '1')).toEqual(['nj', 'ny']);
    expect(bounds.has('unknown')).toBe(false);
    ret.noPickup = [1];
    expect(stopBounds(ds).has('5')).toBe(false);
  });
  it('treats a bus that never reaches New York as New Jersey bound', () => {
    const ds = cityDataset();
    for (const p of ds.patterns) p.stopIds = p.stopIds.filter(id => id !== '3');
    const bounds = stopBounds(ds);
    for (const set of bounds.values()) expect([...set]).toEqual(['nj']);
  });
});

describe('matchesOtherWay', () => {
  const ds = demoDataset, bounds = stopBounds(ds);
  it('is true only when stops really going the other way match', () => {
    expect(matchesOtherWay(ds, bounds, 'ny', 'Port Authority')).toBe(true);
    expect(matchesOtherWay(ds, bounds, 'nj', 'Port Authority')).toBe(false);
    expect(matchesOtherWay(ds, bounds, 'ny', 'zzzz')).toBe(false);
    expect(matchesOtherWay(ds, bounds, 'ny', '  ')).toBe(false);
  });
  it('never sends the rider the other way for a stop boardable in neither direction', () => {
    const withLoose = { ...ds, stops: [...ds.stops, { ...ds.stops[1]!, id: 'LOOSE', name: 'Elm Plaza (no buses board)' }] };
    const b = stopBounds(withLoose);
    expect(b.has('LOOSE')).toBe(false);
    expect(matchesOtherWay(withLoose, b, 'ny', 'Elm Plaza')).toBe(false);
    expect(matchesOtherWay(withLoose, b, 'nj', 'Elm Plaza')).toBe(false);
  });
  it('with a town chosen, counts only that town', () => {
    expect(matchesOtherWay(ds, bounds, 'ny', 'Port Authority', 'New York')).toBe(true);
    expect(matchesOtherWay(ds, bounds, 'ny', 'Port Authority', '')).toBe(false);
    expect(matchesOtherWay(ds, bounds, 'nj', 'Maple', '')).toBe(true);
    expect(matchesOtherWay(ds, bounds, 'nj', 'Maple', 'New York')).toBe(false);
  });
});
