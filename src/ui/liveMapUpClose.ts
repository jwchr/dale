import type { ExpressionSpecification, LayerSpecification, RasterSourceSpecification, SymbolLayerSpecification } from 'maplibre-gl';
import type { FleetVehicle2 } from '../domain/fleet';

/** From this zoom in (D138): vehicles in their real size, each with its route on a sign above it, over the state's air photos. */
export const CLOSE_ZOOM = 14;
/** Never drawn shorter than this many pixels, so a bus can still be found from a few blocks up. */
export const SHORTEST = 24;
/** Real sizes in meters: a 45-foot coach, a Hudson-Bergen light rail car and one passenger rail car. */
export const REAL_SIZE = {
  bus: { long: 13.7, wide: 2.6, tall: 3.5 },
  lightrail: { long: 27.4, wide: 2.7, tall: 3.8 },
  train: { long: 26, wide: 3.2, tall: 4.4 },
} as const satisfies Record<FleetVehicle2['kind'], { long: number; wide: number; tall: number }>;

export const metersPerPixel = (lat: number, zoom: number) => 78_271.517 * Math.cos(lat * Math.PI / 180) / 2 ** zoom;
/** How many times its real size a vehicle is drawn: 1 up close, more only where it would be shorter than `SHORTEST`. */
export const enlarged = (kind: FleetVehicle2['kind'], lat: number, zoom: number) => Math.max(1, SHORTEST * metersPerPixel(lat, zoom) / REAL_SIZE[kind].long);

/** New Jersey's own 2020 air photos: free, no key, and see-through where the state has none, so the drawn map shows there. */
export const PHOTO_CREDIT = 'Photos: NJ Office of GIS, 2020';
export const photoSource: RasterSourceSpecification = { type: 'raster', tileSize: 256, minzoom: CLOSE_ZOOM, maxzoom: 20, attribution: PHOTO_CREDIT,
  bounds: [-75.6, 38.85, -73.85, 41.4], tiles: ['njphoto://{z}/{y}/{x}'] };
export const photoLayer: LayerSpecification = { id: 'photo', type: 'raster', source: 'photo', minzoom: CLOSE_ZOOM,
  paint: { 'raster-opacity': ['interpolate', ['linear'], ['zoom'], CLOSE_ZOOM, 0, CLOSE_ZOOM + 0.6, 1] } };
const PHOTO_SERVER = 'https://maps.nj.gov/arcgis/rest/services/Basemap/Orthos_Natural_2020_NJ_WM/MapServer/tile/';
/** Where the state has no photo it answers with an empty, see-through picture of 872 bytes. A real one is thousands. */
const EMPTY_BYTES = 1000;
/** What came for each square, by `z/y/x`: a photo, an empty picture, or nothing at all. */
const photos = new Map<string, 'photo' | 'empty' | 'failed'>();

/** Fetches one square of the photos and remembers what came, so the map knows where it really has photos. */
export async function loadPhoto(url: string, signal: AbortSignal): Promise<{ data: ArrayBuffer; cacheControl: string | null; expires: string | null }> {
  const square = url.replace('njphoto://', '');
  try {
    const response = await fetch(PHOTO_SERVER + square, { signal });
    if (!response.ok) throw new Error(`photo ${response.status}`);
    const data = await response.arrayBuffer();
    photos.set(square, data.byteLength < EMPTY_BYTES ? 'empty' : 'photo');
    return { data, cacheControl: response.headers.get('cache-control'), expires: response.headers.get('expires') };
  } catch (error) {
    if (!signal.aborted) photos.set(square, 'failed');
    throw error;
  }
}

/** Whether a photo shows at this spot: read from the sharpest square that came, since the map stretches a wider one over a gap. Unknown while it loads. */
export function photoAt(lon: number, lat: number, zoom: number): boolean | undefined {
  const across = (lon + 180) / 360, down = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;
  let failed = false;
  for (let z = Math.min(20, Math.round(zoom) + 1); z >= CLOSE_ZOOM; z--) {
    const came = photos.get(`${z}/${Math.floor(down * 2 ** z)}/${Math.floor(across * 2 ** z)}`);
    if (came === 'photo' || came === 'empty') return came === 'photo';
    failed ||= came === 'failed';
  }
  return failed ? false : undefined;
}
/** The photos already show every building, so the drawn ones step aside where there are photos. */
export const BUILDINGS = 0.9;
export const BUILDINGS_UNDER_PHOTO: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], CLOSE_ZOOM, BUILDINGS, CLOSE_ZOOM + 0.6, 0];

/** The drawn map with the photos over its ground and under its names. Names turn black on white there, to read on any photo. */
export function withPhoto(detail: readonly LayerSpecification[]): LayerSpecification[] {
  const names = detail.filter(layer => layer.type === 'symbol');
  return [...detail.filter(layer => layer.type !== 'symbol'), photoLayer,
    ...names.flatMap((layer): LayerSpecification[] => (layer.minzoom ?? 0) >= CLOSE_ZOOM ? [onPhoto(layer)]
      : (layer.maxzoom ?? Infinity) <= CLOSE_ZOOM ? [layer] : [{ ...layer, maxzoom: CLOSE_ZOOM }, { ...onPhoto(layer), id: `${layer.id}-photo`, minzoom: CLOSE_ZOOM }])];
}
const onPhoto = (layer: SymbolLayerSpecification): SymbolLayerSpecification =>
  ({ ...layer, paint: { ...layer.paint, 'text-color': '#111111', 'text-halo-color': 'rgba(255,255,255,0.92)', 'text-halo-width': 2 } });

/** The followed vehicle's sign is bigger and framed in Dale's gold, so it stands out from another bus's right behind it. */
const SIGN = 'sign', MY_SIGN = 'mysign', MINE_BIGGER = 1.35, MINE_FRAME = '#ffc928';
const roofPixels = (zoom: number): number => -Math.round(REAL_SIZE.bus.tall * enlarged('bus', 40.8, zoom) / metersPerPixel(40.8, zoom) * Math.sin(60 * Math.PI / 180));
/** The name of the picture on each vehicle's sign: the followed one, by its key, has its own. */
export const signImage = (mine?: string): ExpressionSpecification => ['concat', ['case', ['==', ['get', 'key'], mine ?? ''], MY_SIGN, SIGN], '|', ['get', 'color'], '|', ['get', 'ink'], '|', ['get', 'route']];
/** The route on a sign, on a thin stem that stands on the vehicle's roof. One picture for each route and color, made when it is first needed. */
export const signLayer: SymbolLayerSpecification = { id: 'fleet-signs', type: 'symbol', source: 'boxes', minzoom: CLOSE_ZOOM, filter: ['==', ['geometry-type'], 'Point'],
  layout: { 'icon-image': signImage(), 'icon-anchor': 'bottom', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
    'icon-size': ['interpolate', ['linear'], ['zoom'], CLOSE_ZOOM, 0.7, 17, 1] },
  paint: { 'icon-translate-anchor': 'viewport', 'icon-translate': ['interpolate', ['exponential', 2], ['zoom'], ...[CLOSE_ZOOM, 16.7, 19.5].flatMap(zoom => [zoom, ['literal', [0, roofPixels(zoom)]]])] as unknown as ExpressionSpecification } };

export const signName = ({ color, ink, route, mine }: { color: string; ink: string; route: string; mine?: boolean }) => [mine ? MY_SIGN : SIGN, color, ink, route].join('|');
/** The picture for a sign's name, or nothing when the name is not a sign's. */
export function drawSign(id: string, ratio: number): ImageData | undefined {
  const [kind, color, ink, ...rest] = id.split('|'), route = rest.join('|');
  if ((kind !== SIGN && kind !== MY_SIGN) || !color || !ink) return undefined;
  const mine = kind === MY_SIGN, frame = mine ? 3 : 2;
  if (mine) ratio *= MINE_BIGGER;
  const canvas = document.createElement('canvas'), font = '700 15px system-ui, Roboto, Helvetica, Arial, sans-serif', high = 27, stem = 44, edge = 4;
  const measure = canvas.getContext('2d');
  if (!measure) return undefined;
  measure.font = font;
  const wide = Math.max(34, Math.ceil(measure.measureText(route).width) + 18);
  canvas.width = Math.ceil((wide + edge * 2) * ratio);
  canvas.height = Math.ceil((high + stem + edge) * ratio);
  const c = canvas.getContext('2d', { willReadFrequently: true })!;
  c.scale(ratio, ratio);
  c.shadowColor = 'rgba(0,0,0,.55)'; c.shadowBlur = 3 * ratio;
  c.fillStyle = mine ? MINE_FRAME : '#ffffff';
  c.fillRect(edge + wide / 2 - 1, edge + high - 2, 2, stem + 2);
  c.beginPath(); c.roundRect(edge, edge, wide, high, 9); c.fill();
  c.shadowColor = 'transparent';
  c.fillStyle = color;
  c.beginPath(); c.roundRect(edge + frame, edge + frame, wide - frame * 2, high - frame * 2, 9 - frame); c.fill();
  c.fillStyle = ink; c.font = font; c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillText(route, edge + wide / 2, edge + high / 2 + 0.5);
  return c.getImageData(0, 0, canvas.width, canvas.height);
}
