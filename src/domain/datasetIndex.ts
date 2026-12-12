import type { Dataset } from './types';

function index<T extends { id: string }>(items: readonly T[]): ReadonlyMap<string, T> {
  return new Map(items.map(item => [item.id, item]));
}

function buildIndex(ds: Dataset) {
  return {
    source: { trips: ds.trips, stops: ds.stops, patterns: ds.patterns, routes: ds.routes },
    maps: { trips: index(ds.trips), stops: index(ds.stops), patterns: index(ds.patterns), routes: index(ds.routes) },
  };
}

// Validated schedules have unique IDs and are normally replaced as a whole.
const indexes = new WeakMap<Dataset, ReturnType<typeof buildIndex>>();

export function byId(ds: Dataset) {
  let result = indexes.get(ds);
  if (!result || result.source.trips !== ds.trips || result.source.stops !== ds.stops
    || result.source.patterns !== ds.patterns || result.source.routes !== ds.routes
    || result.maps.trips.size !== ds.trips.length || result.maps.stops.size !== ds.stops.length
    || result.maps.patterns.size !== ds.patterns.length || result.maps.routes.size !== ds.routes.length) {
    result = buildIndex(ds);
    indexes.set(ds, result);
  }
  return result.maps;
}
