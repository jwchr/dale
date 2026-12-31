import { layers, namedFlavor } from '@protomaps/basemaps';
import type { Feature, FeatureCollection, Point, Polygon } from 'geojson';
import { addProtocol, LngLat, Map as MapLibreMap, NavigationControl, type ExpressionSpecification, type GeoJSONSource, type LayerSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { liveNow } from '../data/appClock';
import { holdUpdates } from '../data/appUpdate';
import { who } from '../charge/yourPrices';
import type { FleetVehicle2 } from '../domain/fleet';
import { fleetBearing, fleetMotion, isFreshFleetFix, startFleetMotion, type FleetMotion } from '../domain/fleetMotion';
import { easeToRoad, type Pull, type RoadPiece } from '../domain/nearRoad';
import { inkOn, railLineByCode } from '../domain/railLines';
import { formatTime12 } from '../domain/time';
import type { Dataset } from '../domain/types';
import type { EarthScene } from '../earth/earthScene';
import { AREA_LAYERS, areaFilter, areaView, BORDER_LAYERS, bordersSource, type Area } from './liveMapBorders';
import type { Lang } from './i18n';
import { liveMapStrings } from './liveMapStrings';
import { BUILDINGS, BUILDINGS_UNDER_PHOTO, CLOSE_ZOOM, drawSign, enlarged, loadPhoto, photoAt, photoSource, REAL_SIZE, signImage, signLayer, withPhoto } from './liveMapUpClose';
import { isFatalMapError } from './mapErrors';
import { mapGlyphs } from './mapGlyphs';
import { ensureMapProtocol, resetMapProtocol } from './mapProtocol';
import { bundledLabelLayers, bundledMapLabel, MAP_FILE } from './mapStyle';
import { mapStrings } from './mapStrings';
import { useFleet } from './useFleet';
import { RAIL_COLOR, vehicleParts } from './vehicleShape';
import { useAllRoads } from './useRouteGeometry';
import './liveMap.css';

addProtocol('njphoto', (request, controller) => loadPhoto(request.url, controller.signal));

const PITCH = 58;
const FOLLOW_ZOOM = 19;
const FOLLOW_PITCH = 60;
const MAX_ZOOM = 19.5;
/** Bergen County just fits a small phone's width here, and its buses should have their numbers. */
const NUMBERS_ZOOM = 9;
/** From this zoom in a vehicle is drawn on the map's nearest street or track: further out the difference is a few pixels. */
const STREET_ZOOM = 15;
const STREETS_EVERY_MS = 1000;
/** Two miles an hour, in meters per millisecond: any slower counts as standing. */
const SLOWEST = 2 / 2236.94;
/** The height of the logo's row, in pixels. */
const TOP_BAR = 60;
/** Google's 3D scene opens when a vehicle is followed, and closes when the map is this far out again (D138). */
const EARTH_ZOOM = 16;
/** Draws nothing. The map drops the tiles no shown layer uses, and vehicles are eased onto the streets in them: this keeps them under Google's scene too. */
const STREETS_LAYER = { id: 'streets-kept', type: 'line', source: 'protomaps', 'source-layer': 'roads', filter: ['==', ['get', 'kind'], 'none'] } as const satisfies LayerSpecification;
const NO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 };
/** One steady color per route, so the same route is the same color all day. */
const ROUTE_COLORS = ['#b933ad', '#0039a6', '#ee352e', '#ff6319', '#00933c', '#996633', '#6cbe45', '#a7a9ac', '#00a1de', '#c60c30'];
function routeColor(route: string) {
  let hash = 0;
  for (const c of route) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return ROUTE_COLORS[hash % ROUTE_COLORS.length]!;
}
function vehicleColor(kind: FleetVehicle2['kind'], route: string) {
  if (kind === 'train') return railLineByCode(route)?.color ?? '#59616d';
  return kind === 'lightrail' ? RAIL_COLOR : routeColor(route);
}
const AREAS = ['bergen', 'north', 'nj'] as const satisfies Area[];
/** The phone's reduce-motion setting stills the camera's swings. The vehicles drive on: where a bus is now is what this map is for (D139). */
const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const DRAW_INTERVAL_MS = 50;
const ATTRIBUTION = '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

const vehiclePoint = ({ key, kind, route, lat, lon }: FleetVehicle2): Feature<Point> => ({
  type: 'Feature', properties: { key, kind, route: bundledMapLabel(route), color: vehicleColor(kind, route), ink: inkOn(vehicleColor(kind, route)) },
  geometry: { type: 'Point', coordinates: [lon, lat] },
});
const vehicleData = (vehicles: readonly FleetVehicle2[]): FeatureCollection<Point> => ({ type: 'FeatureCollection', features: vehicles.map(vehiclePoint) });

/** A standing bus for each vehicle, turned to its direction of travel, and the point its sign stands on: together, so the two never part. */
function boxData(vehicles: readonly FleetVehicle2[], bearings: ReadonlyMap<string, number>, zoom: number): FeatureCollection<Polygon | Point> {
  const features: Feature<Polygon | Point>[] = vehicles.map(vehiclePoint);
  for (const { key, kind, route, lat, lon } of vehicles) {
    // A bus that has not moved since the screen opened has no measured direction yet; it stands facing north until it does.
    const bearing = bearings.get(key) ?? 0;
    const rad = bearing * Math.PI / 180, perLat = 1 / 111_320, perLon = 1 / (111_320 * Math.cos(lat * Math.PI / 180));
    const real = REAL_SIZE[kind], times = enlarged(kind, lat, zoom), long = real.long * times, wide = real.wide * times, tall = real.tall * times;
    const corner = (a: number, b: number): [number, number] => { const along = a * long, across = b * wide; return [
      lon + (along * Math.sin(rad) + across * Math.cos(rad)) * perLon,
      lat + (along * Math.cos(rad) - across * Math.sin(rad)) * perLat,
    ]; };
    const rect = (from: number, to: number, halfWide: number) => {
      const first = corner(to, halfWide);
      return [first, corner(to, -halfWide), corner(from, -halfWide), corner(from, halfWide), first];
    };
    // The sun stood in the south when the state took its photos: shadows fall a little north.
    features.push({ type: 'Feature', properties: { shadow: true }, geometry: { type: 'Polygon', coordinates: [
      rect(-0.52, 0.52, 0.65).map(([x, y]) => [x! + 0.5 * times * perLon, y! + 0.9 * times * perLat])] } });
    for (const { from, to, halfWide, base, height, color } of vehicleParts(kind, vehicleColor(kind, route))) {
      features.push({ type: 'Feature', properties: { key, base: base * tall, height: height * tall, color }, geometry: { type: 'Polygon', coordinates: [rect(from, to, halfWide)] } });
    }
  }
  return { type: 'FeatureCollection', features };
}

/** Show the agency name without its feed suffix. */
const sourceName = (source: string) => source.replace(/ (?:BUSDV2|rail GTFS-RT)$/, '');
const trainBadge: ExpressionSpecification = ['==', ['get', 'kind'], 'train'];

/** A short name for one vehicle that a rider can read out: the start of its public key, which changes at 3 AM. Never the number
 *  painted on it (D115). */
const vehicleCode = (key: string) => key.slice(0, 5).toUpperCase();

export default function LiveMap({ ds, api, lang, now }: { ds: Dataset; api: string; lang: Lang; now: number }) {
  const roads = useAllRoads(ds, api);
  const { packet, previous, state } = useFleet(api, now);
  const s = liveMapStrings[lang];
  const time = liveNow(now);
  const fresh = packet?.vehicles.filter(vehicle => isFreshFleetFix(vehicle.at, time, vehicle.kind)) ?? [];
  const counts = { bus: 0, lightrail: 0, train: 0 };
  for (const vehicle of fresh) counts[vehicle.kind]++;
  const [reduced, setReduced] = useState(() => window.matchMedia(MOTION_QUERY).matches);
  const [area, setArea] = useState<Area>();
  const [failed, setFailed] = useState(false);
  // The tapped vehicle's route is kept, so the panel can still name it if it stops reporting.
  const [pick, setPick] = useState<Pick<FleetVehicle2, 'key' | 'kind' | 'route'>>();
  const picked = fresh.find(vehicle => vehicle.key === pick?.key);
  const pickedSource = picked && packet?.sources[picked.kind];
  const [, setMeasured] = useState(0);
  // The names Google's tiles ask to be credited, while they are on the screen.
  const [credits, setCredits] = useState<string>();
  // A waiting app update must not reload the page out from under a followed bus.
  useEffect(() => (pick ? holdUpdates() : undefined), [pick]);
  const mapElement = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap | undefined>(undefined);
  const bottom = useRef<HTMLDivElement>(null);
  const clock = useRef(now);
  const tracks = useRef<FleetMotion>(new Map());
  const drawn = useRef<FleetVehicle2[]>([]);
  const refreshDraw = useRef<() => void>(undefined);
  const follow = useRef<string | undefined>(undefined);
  const priorPacket = useRef(packet), priorRoads = useRef(roads);
  useLayoutEffect(() => {
    clock.current = now;
    // The first answer usually beats the roads to the phone: once they are here, it is worked out again on them.
    const onRoads = priorRoads.current !== roads && !!packet?.vehicles.some(vehicle => vehicle.was);
    priorRoads.current = roads;
    if (priorPacket.current !== packet || onRoads) {
      tracks.current = startFleetMotion(previous, packet, liveNow(now), onRoads ? undefined : tracks.current, drawn.current, roads);
      priorPacket.current = packet;
      // Speeds live in the tracks; draw again so the panel shows the newly measured one.
      setMeasured(count => count + 1);
    }
    refreshDraw.current?.();
  }, [packet, previous, now, fresh.length, roads]);

  useEffect(() => {
    if (failed || !mapElement.current) return;
    ensureMapProtocol();
    const base = new URL(import.meta.env.BASE_URL, location.href).href;
    const tiles = `pmtiles://${base}${MAP_FILE}`;
    const glyphs = mapGlyphs(base, () => {});
    const detailZoom = 10;
    const flavor = namedFlavor('light');
    const overview = layers('overview', flavor, { lang })
      .filter(layer => ['background', 'earth', 'water'].includes(layer.id))
      .map(layer => ({ ...layer, id: `overview-${layer.id}` }));
    const statewide = bundledLabelLayers(layers('statewide', flavor, { lang })).filter(layer => layer.type !== 'background');
    const detail = bundledLabelLayers(layers('protomaps', flavor, { lang }))
      .filter(layer => layer.type !== 'background' && (layer.maxzoom ?? Infinity) > detailZoom)
      .map(layer => ({ ...layer, id: `detail-${layer.id}`, minzoom: Math.max(layer.minzoom ?? 0, detailZoom) }));
    let m: MapLibreMap;
    try {
      m = new MapLibreMap({
        container: mapElement.current,
        ...areaView('bergen', bottom.current?.offsetHeight),
        minZoom: 5, maxZoom: MAX_ZOOM, maxPitch: 78, dragRotate: false, touchPitch: false, renderWorldCopies: false,
        // Clamp the center, so even a wide, short window can show the whole state.
        transformConstrain: (center, zoom) => ({ center: new LngLat(
          Math.max(-75.8, Math.min(-73.6, center.lng)), Math.max(38.7, Math.min(41.6, center.lat)),
        ), zoom: Math.max(5, Math.min(MAX_ZOOM, zoom)) }),
        attributionControl: { compact: true }, locale: s.locale,
        style: {
          version: 8, glyphs: glyphs.url, sprite: `${base}map/sprites/light`,
          sources: {
            // The coarser tiles fill the margins of wide views beyond the zoom-7 tiles.
            overview: { type: 'vector', tiles: [`${tiles}/{z}/{x}/{y}`], maxzoom: 4, attribution: ATTRIBUTION },
            // These two zoom-7 tiles predate clipping to the detailed archive bounds and cover all of NJ.
            statewide: { type: 'vector', tiles: [`${tiles}/{z}/{x}/{y}`], maxzoom: 7, attribution: ATTRIBUTION },
            protomaps: { type: 'vector', url: tiles, attribution: ATTRIBUTION },
            fleet: { type: 'geojson', data: vehicleData([]), maxzoom: 12 },
            boxes: { type: 'geojson', data: boxData([], new Map(), 0) },
            photo: photoSource,
            borders: bordersSource,
          },
          layers: [...overview, ...statewide, ...withPhoto(detail), ...BORDER_LAYERS, STREETS_LAYER, {
            // Standing buildings in the map's own stone color (heights from the map file; none on record = one low storey).
            id: 'buildings-3d', type: 'fill-extrusion', source: 'protomaps', 'source-layer': 'buildings', minzoom: 12,
            paint: {
              'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'height'], 8], 0, '#ece8e0', 60, '#d9d3c7', 250, '#c4bcae'],
              'fill-extrusion-height': ['coalesce', ['get', 'height'], 8],
              'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
              'fill-extrusion-opacity': BUILDINGS,
            },
          }, {
            // A shadow on the ground sets the vehicle down on the photo.
            id: 'fleet-shadows', type: 'fill', source: 'boxes', minzoom: CLOSE_ZOOM, filter: ['has', 'shadow'], paint: { 'fill-color': '#000000', 'fill-opacity': 0.45, 'fill-antialias': true },
          }, {
            id: 'fleet-boxes', type: 'fill-extrusion', source: 'boxes', minzoom: CLOSE_ZOOM, filter: ['has', 'height'],
            paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-base': ['get', 'base'], 'fill-extrusion-height': ['get', 'height'] },
          }, {
            // The route badge: a plain colored dot from far away, a numbered badge from the whole of Bergen in, a sign over the vehicle up close.
            id: 'fleet-dots', type: 'circle', source: 'fleet', maxzoom: CLOSE_ZOOM,
            paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 2.5, NUMBERS_ZOOM - 0.3, 4,
              NUMBERS_ZOOM, ['case', trainBadge, 15, 8], 10.4, ['case', trainBadge, 19, 10], 16, ['case', trainBadge, 24, 13]],
              'circle-color': ['get', 'color'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 },
          }, {
            id: 'fleet-routes', type: 'symbol', source: 'fleet', minzoom: NUMBERS_ZOOM, maxzoom: CLOSE_ZOOM,
            layout: { 'text-field': ['get', 'route'], 'text-font': ['Noto Sans Medium'], 'text-allow-overlap': true, 'text-ignore-placement': true,
              // A five-letter line code (MNBNP) is set smaller so it stays inside its badge.
              'text-size': ['interpolate', ['linear'], ['zoom'], NUMBERS_ZOOM, ['case', ['>=', ['length', ['get', 'route']], 5], 7, 8], 10.4, ['case', ['>=', ['length', ['get', 'route']], 5], 8, 9], 16, ['case', ['>=', ['length', ['get', 'route']], 5], 10.5, 12]] },
            paint: { 'text-color': ['get', 'ink'] },
          }, signLayer],
        },
      });
    } catch {
      glyphs.dispose();
      setFailed(true);
      return;
    }
    map.current = m;
    m.setMissingStyleImageResolver(id => {
      const ratio = Math.min(3, Math.ceil(window.devicePixelRatio || 1)), sign = drawSign(id, ratio);
      if (sign && !m.hasImage(id)) m.addImage(id, sign, { pixelRatio: ratio });
    });
    setArea('bergen');
    m.touchZoomRotate.disableRotation();
    m.addControl(new NavigationControl({ showCompass: false }), 'top-right');
    // Moving the map by hand lets the bus go, panel and all, so "Stop following" never lingers over a free camera.
    m.on('movestart', event => { if (event.originalEvent) { setArea(undefined); follow.current = undefined; setPick(undefined); } });
    const redraw = () => { lastDraw = -Infinity; drawn.current = []; refreshDraw.current?.(); };
    m.on('zoomend', redraw);
    // Standing buses are built only for the part of the map in view, so a finger drag must rebuild them.
    m.on('moveend', event => { if (event.originalEvent) redraw(); });
    // A fingertip is wider than a dot: take the nearest vehicle within 14 px of the tap, by its badge or its 3D body.
    m.on('click', ({ point }) => {
      const inScene = m.getContainer().dataset.earth && earth?.at(point);
      const near = m.queryRenderedFeatures([[point.x - 14, point.y - 14], [point.x + 14, point.y + 14]], { layers: ['fleet-dots', 'fleet-signs', 'fleet-boxes'] });
      // A badge or sign right under the tap wins over a nearer neighbor's body: the sign floats above its own bus.
      const exact = m.queryRenderedFeatures(point, { layers: ['fleet-dots', 'fleet-signs'] });
      let at: FleetVehicle2 | undefined, bestD = Infinity;
      for (const feature of exact.length ? exact : near) {
        const vehicle = typeof feature.properties.key === 'string' ? (placed.find(v => v.key === feature.properties.key) ?? drawn.current.find(v => v.key === feature.properties.key)) : undefined;
        if (!vehicle) continue;
        const spot = m.project([vehicle.lon, vehicle.lat]);
        const d = (spot.x - point.x) ** 2 + (spot.y - point.y) ** 2;
        if (d < bestD) { bestD = d; at = vehicle; }
      }
      if (m.getContainer().dataset.earth) at = placed.find(v => v.key === inScene);
      if (at) void openScene();
      setPick(at && { key: at.key, kind: at.kind, route: at.route });
      follow.current = at?.key;
      // The camera drops in behind the bus and looks the way it is heading.
      if (at) m.easeTo({ center: [at.lon, at.lat], zoom: Math.max(m.getZoom(), FOLLOW_ZOOM), pitch: FOLLOW_PITCH, bearing: bearings.get(at.key) ?? m.getBearing(), duration: preference.matches ? 0 : 1400 });
      followFrom = performance.now() + (preference.matches ? 0 : 1450);
    });
    let earth: EarthScene | undefined, earthAsked = false, over = false;
    /** The flat map, its vehicles and its credits step aside while Google's scene stands in their place. */
    const flatMap = (show: boolean) => {
      const own = m.getStyle().layers.filter(({ id }) => id !== earth?.layer.id && id !== STREETS_LAYER.id);
      for (const { id } of own) m.setLayoutProperty(id, 'visibility', show ? 'visible' : 'none');
      m.getContainer().classList.toggle('live-map-earth', !show);
      // For tests: Google's terms allow no other map on screen beside its own.
      m.getContainer().dataset.beside = String(own.filter(({ id }) => m.getLayoutProperty(id, 'visibility') !== 'none').length);
    };
    const closeEarth = () => {
      earthAsked = false;
      if (!earth) return;
      const { id } = earth.layer, element = m.getContainer();
      earth = undefined;
      if (m.getLayer(id)) m.removeLayer(id);
      delete element.dataset.earth; element.dataset.earthClosed = ''; // for tests
      // The flat vehicles stood still behind the scene: they start from the ones live now, also when none is.
      m.getSource<GeoJSONSource>('boxes')?.setData(boxData([], new Map(), 0));
      flatMap(true); setCredits(undefined);
      redraw();
    };
    /** Google's scene, for someone signed in. Anything that goes wrong leaves the photos as they are. */
    const openScene = async () => {
      const me = !earthAsked ? who() : undefined;
      if (me?.as !== 'member') return;
      earthAsked = true;
      try {
        const [{ openEarth }, { createEarthScene }] = await Promise.all([import('../earth/opening'), import('../earth/earthScene')]);
        // Someone who left meanwhile must not spend one of the month's openings.
        const opening = over || !earthAsked ? undefined : await openEarth(api, me.key);
        // A weak signal, a full day or a map still being rebuilt: the next bus tapped asks again.
        if (!opening || !m.getLayer('fleet-shadows')) earthAsked = false;
        if (!opening || over || !earthAsked || earth) return;
        const scene = createEarthScene({ map: m, api, opening, onCredits: setCredits, onFailed: () => setTimeout(() => { if (earth === scene) closeEarth(); }),
          onShown: () => { m.getContainer().dataset.earth = 'shown'; setTimeout(() => { if (earth) flatMap(false); }); } });
        earth = scene;
        m.addLayer(scene.layer, 'fleet-shadows');
        redraw();
      } catch { closeEarth(); }
    };
    // Zooming by hand or button lets a followed bus go first ('movestart' above), so this sees every way out.
    m.on('zoomend', () => { if (m.getZoom() < EARTH_ZOOM && !follow.current) closeEarth(); });
    // A phone that took its graphics back returns the map without Google's scene, and with the rest still hidden.
    m.on('style.load', () => { if (earth && !m.getLayer(earth.layer.id)) closeEarth(); });
    const preference = window.matchMedia(MOTION_QUERY);
    /** The vehicle that was followed at the last drawing. */
    let drawnMine: string | undefined;
    /** The vehicles in view up close, where they are drawn. */
    let placed: FleetVehicle2[] = [];
    let styleLoaded = false, frame = 0, lastDraw = -Infinity, lostTimer: ReturnType<typeof setTimeout> | undefined;
    let contextLost = false;
    const cancelFrame = () => { cancelAnimationFrame(frame); frame = 0; };
    const bearings = new Map<string, number>(), pulls = new Map<string, Pull>();
    let followFrom = 0, streets: Record<'road' | 'rail', RoadPiece[]> = { road: [], rail: [] }, streetsRead = -Infinity;
    /** The streets and tracks of the map tiles around the camera, in straight pieces. */
    const readStreets = () => {
      if (performance.now() - streetsRead < STREETS_EVERY_MS) return;
      streetsRead = performance.now();
      streets = { road: [], rail: [] };
      const view = m.getBounds(), pad = 0.002, west = view.getWest() - pad, east = view.getEast() + pad, south = view.getSouth() - pad, north = view.getNorth() + pad;
      for (const { geometry, properties } of m.querySourceFeatures('protomaps', { sourceLayer: 'roads', filter: ['!=', ['get', 'kind'], 'path'] })) {
        const into = properties.kind === 'rail' ? streets.rail : streets.road, oneway = properties.oneway === 'yes', tunnel = !!properties.is_tunnel;
        for (const line of geometry.type === 'LineString' ? [geometry.coordinates] : geometry.type === 'MultiLineString' ? geometry.coordinates : [])
          for (let i = 1; i < line.length; i++) {
            const [lon1, lat1] = line[i - 1] as [number, number], [lon2, lat2] = line[i] as [number, number];
            if (Math.max(lon1, lon2) > west && Math.min(lon1, lon2) < east && Math.max(lat1, lat2) > south && Math.min(lat1, lat2) < north) into.push({ lon1, lat1, lon2, lat2, oneway, tunnel });
          }
      }
      m.getContainer().dataset.streets = String(streets.road.length); // for tests
    };
    const draw = () => {
      if (!styleLoaded || document.hidden || contextLost) return;
      const source = m.getSource<GeoJSONSource>('fleet');
      if (!source) return;
      const vehicles = fleetMotion(tracks.current, liveNow(clock.current));
      const unchanged = drawnMine === follow.current && drawn.current.length === vehicles.length && vehicles.every(({ key, kind, route, lat, lon }, i) => {
        const old = drawn.current[i];
        return old?.key === key && old.kind === kind && old.route === route && old.lat === lat && old.lon === lon;
      });
      if (!unchanged) {
        const zoom = m.getZoom(), now = performance.now(), gone = Math.min(1000, now - lastDraw);
        // The badges are not drawn up close, and the standing vehicles not from afar.
        if (zoom < CLOSE_ZOOM + 0.5) source.setData(vehicleData(vehicles));
        // A stopped bus keeps the direction it was last measured traveling.
        for (const { key } of vehicles) {
          const heading = fleetBearing(tracks.current.get(key), liveNow(clock.current));
          if (heading !== undefined) bearings.set(key, heading);
        }
        if (bearings.size > vehicles.length + 500) { const live = new Set(vehicles.map(v => v.key)); for (const key of bearings.keys()) if (!live.has(key)) bearings.delete(key); }
        const view = m.getBounds(), padLat = (view.getNorth() - view.getSouth()) * 0.15, padLon = (view.getEast() - view.getWest()) * 0.15;
        const inView = zoom >= CLOSE_ZOOM - 0.5 ? vehicles.filter(({ key, lat, lon }) => key === follow.current ||
          (lat > view.getSouth() - padLat && lat < view.getNorth() + padLat && lon > view.getWest() - padLon && lon < view.getEast() + padLon)) : [];
        if (zoom >= STREET_ZOOM) readStreets(); else pulls.clear();
        const facing = new Map(bearings);
        placed = zoom < STREET_ZOOM ? inView : inView.map(vehicle => {
          const track = tracks.current.get(vehicle.key), // A bus on its route's shape is on its street already: pulled further, it would turn into one the route never takes.
            driving = (track?.metersPerMs ?? 0) > SLOWEST && !track?.way?.roads.length;
          const pull = easeToRoad(pulls.get(vehicle.key), vehicle, bearings.get(vehicle.key), driving, streets[vehicle.kind === 'bus' ? 'road' : 'rail'], gone);
          pulls.set(vehicle.key, pull);
          if (pull.heading !== undefined) facing.set(vehicle.key, pull.heading);
          return { ...vehicle, lat: vehicle.lat + pull.lat, lon: vehicle.lon + pull.lon };
        });
        if (pulls.size > placed.length + 200) for (const key of pulls.keys()) if (!placed.some(v => v.key === key)) pulls.delete(key);
        const followed = follow.current && (placed.find(v => v.key === follow.current) ?? vehicles.find(v => v.key === follow.current));
        if (followed && now > followFrom) {
          // Turn with the bus a little each frame, the short way round, so corners swing instead of snapping.
          // On a phone set to less motion the map keeps the heading it had when the bus was tapped (D139).
          const heading = facing.get(followed.key), was = m.getBearing();
          const turn = heading === undefined ? 0 : ((heading - was + 540) % 360) - 180;
          // Half way between the logo and the panel, which grows with the phone's text size: never under the panel.
          const { top = 0, bottom: under = 0 } = m.getPadding(), part = preference.matches ? 1 : 0.12, panel = bottom.current?.offsetHeight ?? 0;
          m.jumpTo({ center: [followed.lon, followed.lat], bearing: preference.matches ? was : was + turn * 0.12,
            padding: { top: top + (TOP_BAR - top) * part, bottom: under + (panel - under) * part, left: 0, right: 0 } });
        }
        if (m.getContainer().dataset.earth) m.triggerRepaint(); else m.getSource<GeoJSONSource>('boxes')?.setData(boxData(placed, facing, zoom));
        earth?.show(placed.map(({ key, kind, route, lat, lon }) => { const color = vehicleColor(kind, route);
          return { key, kind, lat, lon, heading: facing.get(key) ?? 0, color, ink: inkOn(color), route: bundledMapLabel(route), mine: key === follow.current, tunnel: pulls.get(key)?.tunnel }; }));
        lastDraw = now;
      }
      drawn.current = vehicles; drawnMine = follow.current;
    };
    const animate = (time: number) => {
      frame = 0;
      if (document.hidden || contextLost) return;
      if (time - lastDraw >= DRAW_INTERVAL_MS) draw();
      if (drawn.current.length) frame = requestAnimationFrame(animate);
    };
    const refresh = () => {
      cancelFrame(); draw();
      if (!document.hidden && !contextLost && drawn.current.length) frame = requestAnimationFrame(animate);
    };
    refreshDraw.current = refresh;
    const visibility = () => {
      clearTimeout(lostTimer);
      if (contextLost && !document.hidden) lostTimer = setTimeout(() => setFailed(true), 5000);
      refresh();
    };
    const motion = () => setReduced(preference.matches);
    preference.addEventListener('change', motion);
    document.addEventListener('visibilitychange', visibility);
    m.on('style.load', () => { styleLoaded = true; refresh(); });
    // Drawn buildings step aside only where the middle of the map has a photo: none past the state line, or with no signal.
    let photo = false;
    const checkPhoto = () => {
      const { lng, lat } = m.getCenter(), zoom = m.getZoom(), now = zoom < CLOSE_ZOOM ? false : photoAt(lng, lat, zoom) ?? photo;
      if (now === photo || !m.getLayer('buildings-3d')) return;
      photo = now;
      m.setPaintProperty('buildings-3d', 'fill-extrusion-opacity', photo ? BUILDINGS_UNDER_PHOTO : BUILDINGS);
      if (photo) m.getContainer().dataset.photo = 'shown'; else delete m.getContainer().dataset.photo; // for tests
    };
    m.on('sourcedata', event => { if (event.sourceId === 'photo') checkPhoto(); });
    m.on('error', checkPhoto);
    m.on('moveend', checkPhoto);
    m.on('error', event => { if (isFatalMapError(event, styleLoaded)) setFailed(true); });
    m.on('webglcontextlost', () => { contextLost = true; visibility(); });
    m.on('webglcontextrestored', () => { contextLost = false; visibility(); });
    return () => {
      over = true;
      // A map taken down whole never tells its layers, and Google's scene would keep its clock and its workers. (No style: the phone took the graphics, and it is told.)
      if (earth && m.style && m.getLayer(earth.layer.id)) m.removeLayer(earth.layer.id);
      earth = undefined; setCredits(undefined);
      // The next map stands in this same element: nothing of Google's scene may stay on it.
      const element = m.getContainer();
      element.classList.remove('live-map-earth');
      delete element.dataset.earth; delete element.dataset.earthClosed; delete element.dataset.beside;
      refreshDraw.current = undefined;
      map.current = undefined;
      drawn.current = [];
      cancelFrame(); clearTimeout(lostTimer);
      preference.removeEventListener('change', motion);
      document.removeEventListener('visibilitychange', visibility);
      glyphs.dispose(); m.remove();
    };
  }, [failed, lang, s.locale, api]);

  useEffect(() => {
    const m = map.current;
    if (!m || failed) return;
    const paint = () => {
      // The followed one keeps a thicker ring from afar; up close its sign is bigger, framed in gold and drawn over every other sign.
      const mine: ExpressionSpecification = ['==', ['get', 'key'], picked?.key ?? ''];
      m.setPaintProperty('fleet-dots', 'circle-stroke-width', ['case', mine, 4, 1.5]);
      m.setLayoutProperty('fleet-signs', 'symbol-sort-key', ['case', mine, 1, 0]);
      m.setLayoutProperty('fleet-signs', 'icon-image', signImage(picked?.key));
    };
    // isStyleLoaded() is false whenever tiles are still arriving (always, right after the camera moves to a bus), so ask for the
    // layer itself. Without it the style is still to come, and one waiting paint is dropped when another bus is picked.
    if (m.getLayer('fleet-dots')) { paint(); return; }
    void m.once('style.load', paint);
    return () => { m.off('style.load', paint); };
  }, [picked?.key, failed, lang, s.locale, api]); // and whenever the map above is made anew

  function zoomTo(next: Area) {
    const m = map.current;
    if (!m) return;
    setArea(next);
    follow.current = undefined;
    const duration = reduced ? 0 : 650;
    setPick(undefined);
    m.setPadding(NO_PADDING);
    for (const layer of AREA_LAYERS) if (m.getLayer(layer)) m.setFilter(layer, areaFilter(layer, next));
    const { bounds, fitBoundsOptions } = areaView(next, bottom.current?.offsetHeight);
    m.fitBounds(bounds, { ...fitBoundsOptions, duration, bearing: 0 });
  }

  function stopFollowing() {
    follow.current = undefined;
    setPick(undefined);
    map.current?.easeTo({ bearing: 0, pitch: PITCH, padding: NO_PADDING, zoom: Math.min(map.current.getZoom(), 15.5), duration: reduced ? 0 : 900 });
  }
  // Speed is its average over the last two minutes, the one it is drawn moving at.
  const track = picked && tracks.current.get(picked.key), speed = track?.metersPerMs, mph = speed === undefined ? undefined : speed * 1000 * 2.23694;

  // "Bus 165 · NJ Transit update 9 seconds ago": the name in bold, the source and age on a line of their own.
  const pickedText = picked && pickedSource ? s.picked(picked.kind, (picked.kind === 'train' && railLineByCode(picked.route)?.name) || bundledMapLabel(picked.route),
    Math.max(0, Math.round((time - picked.at) / 1000)), sourceName(pickedSource.source)) : '';
  const split = pickedText.lastIndexOf(' · '), pickedName = pickedText.slice(0, split), pickedAge = pickedText.slice(split + 3);

  return <section className="card live-map">
    <h1 className="sr-only">{s.title}</h1>
    {failed ? <div className="map-failed"><p className="warn small" role="note">{s.failed}</p>
      <button type="button" className="ghost" onClick={() => { resetMapProtocol(); setFailed(false); }}>{mapStrings[lang].retry}</button></div>
      : <div ref={mapElement} className="route-map live-map-canvas" role="region" aria-label={s.title} />}
    <div ref={bottom} className="live-map-bottom">
      {!picked && pick && <div className="live-map-follow">
        {/* With no live vehicle at all the count line already says so; the bus is not singled out as "not reporting". */}
        <div><p className="live-map-picked" role="status">{s.gone(pick.kind, (pick.kind === 'train' && railLineByCode(pick.route)?.name) || bundledMapLabel(pick.route), fresh.length > 0)} <span className="live-map-id">{s.id(vehicleCode(pick.key))}</span></p></div>
        <button type="button" className="ghost" onClick={stopFollowing}>{s.stop}</button>
      </div>}
      {picked && pickedSource && <div className="live-map-follow">
        <span className="live-map-badge" aria-hidden="true" style={{ background: vehicleColor(picked.kind, picked.route),
          color: inkOn(vehicleColor(picked.kind, picked.route)) }}>{bundledMapLabel(picked.route)}</span>
        <div>
          <p className="live-map-picked" role="status">{pickedName} <span className="live-map-id">{s.id(vehicleCode(picked.key))}</span><span className="sr-only"> · </span><span className="live-map-source">{pickedAge}</span></p>
          <p className="small live-map-speed">{mph === undefined ? s.unmeasured : mph < 2 ? s.stopped : s.moving(Math.round(mph))}</p>
          {picked.load && <p className="small live-map-load">{s.load[picked.load]}</p>}
        </div>
        <button type="button" className="ghost" onClick={stopFollowing}>{s.stop}</button>
      </div>}
      {!failed && !pick && <div className="choice-list" role="group" aria-label={s.zoom}>
        {AREAS.map(key => <button key={key} type="button" className="chip" aria-pressed={area === key} onClick={() => zoomTo(key)}>{s[key]}</button>)}
      </div>}
      {credits !== undefined && <p className="live-map-google"><span className="live-map-google-name">Google Maps</span> {credits}</p>}
      <p className="small live-map-count" role="status">{state === 'loading' ? s.loading : fresh.length && packet
        // The followed one's card already names its source and age, and the whole state's count says nothing about it.
        ? picked ? s.estimate : s.counts(counts, [...new Set(Object.values(packet.sources).map(({ source }) => sourceName(source)))].join(', '),
          formatTime12(Math.max(...fresh.map(vehicle => vehicle.at)), 'America/New_York', lang))
          + ` ${s.estimate}`
        : s.none}</p>
    </div>
  </section>;
}
