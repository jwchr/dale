import type { FilterSpecification, GeoJSONSourceSpecification, LayerSpecification, LngLatBoundsLike } from 'maplibre-gl';
import { NJ_BORDERS } from '../data/njBorders';
import { CLOSE_ZOOM } from './liveMapUpClose';

export type Area = keyof typeof NJ_BORDERS;
/** The line around the area picked last. All NJ has none of its own: the state line is always there. */
export const AREA_LINE = 'area-line';

/** Well past every place the map can be moved to. */
const AROUND = [[-88, 32], [-62, 32], [-62, 48], [-88, 48], [-88, 32]];
/** New Jersey's line, a line for each area a button zooms to, and everything that is not New Jersey. */
export const bordersSource: GeoJSONSourceSpecification = { type: 'geojson', data: { type: 'FeatureCollection', features: [
  { type: 'Feature', properties: { area: 'outside' }, geometry: { type: 'Polygon', coordinates: [AROUND, ...NJ_BORDERS.nj] } },
  ...(['nj', 'north', 'bergen'] as const).map(area => ({ type: 'Feature' as const, properties: { area }, geometry: { type: 'MultiLineString' as const, coordinates: NJ_BORDERS[area] } })),
] } };

const only = (area: Area | 'outside'): FilterSpecification => ['==', ['get', 'area'], area];
/** Gone by the time the photos are in full: up close a bus in the city is seen as clearly as one in New Jersey. */
const fades = (opacity: number) => ['interpolate', ['linear'], ['zoom'], CLOSE_ZOOM - 1.5, opacity, CLOSE_ZOOM, 0] as ['interpolate', ['linear'], ['zoom'], number, number, number, number];
const line = (id: string, area: Area, color: string, wide: number): LayerSpecification => ({ id, type: 'line', source: 'borders', maxzoom: CLOSE_ZOOM, filter: only(area),
  layout: { 'line-join': 'round', 'line-cap': 'round' },
  paint: { 'line-color': color, 'line-opacity': fades(1), 'line-width': ['interpolate', ['linear'], ['zoom'], 6, wide * 0.6, 10, wide] } });
/** Over the drawn map and its names, under every vehicle. */
export const BORDER_LAYERS: LayerSpecification[] = [
  { id: 'other-states', type: 'fill', source: 'borders', maxzoom: CLOSE_ZOOM, filter: only('outside'), paint: { 'fill-color': '#24324a', 'fill-opacity': fades(0.42), 'fill-antialias': false } },
  line('state-line-edge', 'nj', '#ffffff', 5), line('state-line', 'nj', '#14213d', 2.5), line(AREA_LINE, 'bergen', '#0057a8', 5),
];

const PITCH: Record<Area, number> = { bergen: 40, north: 35, nj: 25 };
/** Where the camera stands to fill the screen with one area. The top and bottom of the map lie under the logo and the buttons. */
export function areaView(area: Area) {
  const ring = NJ_BORDERS[area][0]!, lons = ring.map(([lon]) => lon), lats = ring.map(([, lat]) => lat);
  const bounds: LngLatBoundsLike = [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
  return { bounds, fitBoundsOptions: { padding: { top: 76, bottom: 130, left: 18, right: 18 }, pitch: PITCH[area] } };
}
