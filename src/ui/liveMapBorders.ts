import type { FilterSpecification, GeoJSONSourceSpecification, LayerSpecification, LngLatBoundsLike } from 'maplibre-gl';
import { NJ_BORDERS } from '../data/njBorders';
import { CLOSE_ZOOM } from './liveMapUpClose';

export type Area = keyof typeof NJ_BORDERS;
/** What follows the area picked last: its line, that line's white edge, and a light shade over everything around it. */
export const AREA_LAYERS = ['area-shade', 'area-edge', 'area-line'] as const;
export const areaFilter = (layer: typeof AREA_LAYERS[number], area: Area) => only(layer === 'area-shade' ? `around-${area}` : area);

/** The whole world: a wide window zoomed all the way out shows far more than the places the map can be moved to. */
const AROUND = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];
/** New Jersey's line, a line for each area a button zooms to, and everything that is not New Jersey. */
export const bordersSource: GeoJSONSourceSpecification = { type: 'geojson', data: { type: 'FeatureCollection', features: [
  ...(['nj', 'north', 'bergen'] as const).flatMap(area => [
    { type: 'Feature' as const, properties: { area: `around-${area}` }, geometry: { type: 'Polygon' as const, coordinates: [AROUND, ...NJ_BORDERS[area]] } },
    { type: 'Feature' as const, properties: { area }, geometry: { type: 'MultiLineString' as const, coordinates: NJ_BORDERS[area] } }]),
] } };

const only = (area: Area | `around-${Area}`): FilterSpecification => ['==', ['get', 'area'], area];
/** Gone by the time the photos are in full: up close a bus in the city is seen as clearly as one in New Jersey. */
const fades = (opacity: number) => ['interpolate', ['linear'], ['zoom'], CLOSE_ZOOM - 1.5, opacity, CLOSE_ZOOM, 0] as ['interpolate', ['linear'], ['zoom'], number, number, number, number];
const line = (id: string, area: Area, color: string, wide: number): LayerSpecification => ({ id, type: 'line', source: 'borders', maxzoom: CLOSE_ZOOM, filter: only(area),
  layout: { 'line-join': 'round', 'line-cap': 'round' },
  paint: { 'line-color': color, 'line-opacity': fades(1), 'line-width': ['interpolate', ['linear'], ['zoom'], 6, wide * 0.6, 10, wide] } });
/** Nearly black, so the names under it keep their contrast. */
const shade = (id: string, around: Area, opacity: number): LayerSpecification => ({ id, type: 'fill', source: 'borders', maxzoom: CLOSE_ZOOM, filter: only(`around-${around}`),
  paint: { 'fill-color': '#0b1424', 'fill-opacity': fades(opacity), 'fill-antialias': false } });
/** Over the drawn map and its names, under every vehicle. */
export const BORDER_LAYERS: LayerSpecification[] = [
  shade('other-states', 'nj', 0.3), shade('area-shade', 'bergen', 0.13),
  line('state-line-edge', 'nj', '#ffffff', 5), line('state-line', 'nj', '#14213d', 2.5), line('area-edge', 'bergen', '#ffffff', 9), line('area-line', 'bergen', '#0057a8', 5),
];

const PITCH: Record<Area, number> = { bergen: 40, north: 35, nj: 25 };
/** Where the camera stands to fill the screen with one area, clear of the logo above and of the buttons and the count below, which are `panel` pixels
 *  tall now and up to two lines taller once the count is in. */
export function areaView(area: Area, panel = 0) {
  const ring = NJ_BORDERS[area][0]!, lons = ring.map(([lon]) => lon), lats = ring.map(([, lat]) => lat);
  const bounds: LngLatBoundsLike = [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
  return { bounds, fitBoundsOptions: { padding: { top: 76, bottom: Math.max(158, panel + 36), left: 18, right: 18 }, pitch: PITCH[area] } };
}
