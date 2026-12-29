import { layers, namedFlavor } from '@protomaps/basemaps';
import type { Feature, FeatureCollection, Point, Polygon } from 'geojson';
import { LngLat, Map as MapLibreMap, NavigationControl, type ExpressionSpecification, type GeoJSONSource, type LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { liveNow } from '../data/appClock';
import { holdUpdates } from '../data/appUpdate';
import type { FleetVehicle2 } from '../domain/fleet';
import { fleetBearing, fleetMotion, isFreshFleetFix, startFleetMotion, type FleetMotion } from '../domain/fleetMotion';
import { inkOn, railLineByCode } from '../domain/railLines';
import { formatTime12 } from '../domain/time';
import type { Dataset } from '../domain/types';
import type { Lang } from './i18n';
import { liveMapStrings } from './liveMapStrings';
import { isFatalMapError } from './mapErrors';
import { mapGlyphs } from './mapGlyphs';
import { ensureMapProtocol, resetMapProtocol } from './mapProtocol';
import { bundledLabelLayers, bundledMapLabel, MAP_FILE } from './mapStyle';
import { mapStrings } from './mapStrings';
import { useFleet } from './useFleet';
import { useMapRoads } from './useRouteGeometry';
import './liveMap.css';

const PITCH = 58;
const BERGEN = { center: [-74.05, 40.89] as [number, number], zoom: 10.6, pitch: PITCH };
const NORTH_NJ: LngLatBoundsLike = [[-75.22, 40.48], [-73.89, 41.38]];
const ALL_NJ: LngLatBoundsLike = [[-75.57, 38.92], [-73.89, 41.37]];
/** Standing buses are drawn larger than life so they read on a phone: 19 m long, 4.4 m wide, 5.4 m tall. */
const BUS = { half: 13, halfWide: 3, lower: 3, band: 5.4, top: 7.4 };
const BOX_ZOOM = 14;
const FOLLOW_ZOOM = 19.1;
const FOLLOW_PITCH = 72;
const MAX_ZOOM = 19.5;
/** One steady color per route, so the same route is the same color all day. */
const ROUTE_COLORS = ['#b933ad', '#0039a6', '#ee352e', '#ff6319', '#00933c', '#996633', '#6cbe45', '#a7a9ac', '#00a1de', '#c60c30'];
const RAIL_COLOR = '#f2a900';
function routeColor(route: string) {
  let hash = 0;
  for (const c of route) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return ROUTE_COLORS[hash % ROUTE_COLORS.length]!;
}
function vehicleColor(kind: FleetVehicle2['kind'], route: string) {
  if (kind === 'train') return railLineByCode(route)?.color ?? '#59616d';
  return kind === 'lightrail' ? RAIL_COLOR : routeColor(route);
}
const AREAS = ['bergen', 'north', 'nj'] as const;
type Area = typeof AREAS[number];
/** The phone's reduce-motion setting stills the camera's swings. The vehicles drive on: where a bus is now is what this map is for (D139). */
const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const DRAW_INTERVAL_MS = 50;
const ATTRIBUTION = '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

function vehicleData(vehicles: readonly FleetVehicle2[]): FeatureCollection<Point> {
  return { type: 'FeatureCollection', features: vehicles.map(({ key, kind, route, lat, lon }) => ({
    type: 'Feature', properties: { key, kind, route: bundledMapLabel(route), color: vehicleColor(kind, route), ink: kind === 'train' ? inkOn(vehicleColor(kind, route)) : '#ffffff' },
    geometry: { type: 'Point', coordinates: [lon, lat] },
  })) };
}

/** A standing bus for each vehicle, turned to its measured direction of travel. */
function boxData(vehicles: readonly FleetVehicle2[], bearings: ReadonlyMap<string, number>): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const { key, kind, route, lat, lon } of vehicles) {
    // A bus that has not moved since the screen opened has no measured direction yet; it stands facing north until it does.
    const bearing = bearings.get(key) ?? 0;
    const rad = bearing * Math.PI / 180, perLat = 1 / 111_320, perLon = 1 / (111_320 * Math.cos(lat * Math.PI / 180));
    const corner = (along: number, across: number): [number, number] => [
      lon + (along * Math.sin(rad) + across * Math.cos(rad)) * perLon,
      lat + (along * Math.cos(rad) - across * Math.sin(rad)) * perLat,
    ];
    const rect = (from: number, to: number, halfWide: number) => {
      const first = corner(to, halfWide);
      return [first, corner(to, -halfWide), corner(from, -halfWide), corner(from, halfWide), first];
    };
    const ring = rect(-BUS.half, BUS.half, BUS.halfWide);
    // Light rail keeps one color; a bus wears the NJ Transit paint (D116): white body, black windows, blue, purple and orange stripes.
    const slabs: (readonly [number, number, string, number[][]])[] = kind === 'train'
      ? [[0.5, BUS.lower, vehicleColor(kind, route), ring], [BUS.lower, BUS.top, '#c9ced6', ring]]
      : kind === 'lightrail'
        ? [[0.5, BUS.lower, RAIL_COLOR, ring], [BUS.lower, BUS.band, '#2b3340', ring], [BUS.band, BUS.top, '#f4f6f8', ring]]
        : [
        [0.3, 0.8, '#1b1f26', ring], [0.8, 2.4, '#ffffff', ring],
        [2.4, 2.8, '#f47b20', ring], [2.8, 3.2, '#b5338a', ring], [3.2, 3.6, '#0a3d91', ring],
        [3.6, 5.6, '#12161c', ring], [5.6, BUS.top, '#ffffff', ring],
        [BUS.top, BUS.top + 0.6, '#59616d', rect(-BUS.half * 0.45, BUS.half * 0.45, BUS.halfWide * 0.6)],
        // The windshield wraps the front; white posts split the side glass into windows.
        [2.4, 5.6, '#12161c', rect(BUS.half - 0.6, BUS.half + 0.12, BUS.halfWide + 0.06)],
        [1, 2, '#fff3c4', rect(BUS.half - 0.2, BUS.half + 0.16, BUS.halfWide * 0.85)],
      ];
    if (kind === 'bus') for (let post = -BUS.half + 2.2; post < BUS.half - 3; post += 3.4) {
      slabs.push([3.6, 5.6, '#ffffff', rect(post, post + 0.45, BUS.halfWide + 0.06)]);
    }
    for (const [base, height, paint, shape] of slabs) {
      features.push({ type: 'Feature', properties: { key, base, height, color: paint }, geometry: { type: 'Polygon', coordinates: [shape] } });
    }
  }
  return { type: 'FeatureCollection', features };
}

/** Show the agency name without its feed suffix. */
const sourceName = (source: string) => source.replace(/ (?:BUSDV2|rail GTFS-RT)$/, '');
const trainBadge: ExpressionSpecification = ['==', ['get', 'kind'], 'train'];

export default function LiveMap({ ds, api, lang, now }: { ds: Dataset; api: string; lang: Lang; now: number }) {
  const roads = useMapRoads(ds, api);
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
  // A waiting app update must not reload the page out from under a followed bus.
  useEffect(() => (pick ? holdUpdates() : undefined), [pick]);
  const mapElement = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap | undefined>(undefined);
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
        ...BERGEN,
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
            boxes: { type: 'geojson', data: boxData([], new Map()) },
          },
          layers: [...overview, ...statewide, ...detail, {
            // Standing buildings in the map's own stone color (heights from the map file; none on record = one low storey).
            id: 'buildings-3d', type: 'fill-extrusion', source: 'protomaps', 'source-layer': 'buildings', minzoom: 12,
            paint: {
              'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'height'], 8], 0, '#ece8e0', 60, '#d9d3c7', 250, '#c4bcae'],
              'fill-extrusion-height': ['coalesce', ['get', 'height'], 8],
              'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
              'fill-extrusion-opacity': 0.9,
            },
          }, {
            id: 'fleet-boxes', type: 'fill-extrusion', source: 'boxes', minzoom: BOX_ZOOM,
            paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-base': ['get', 'base'], 'fill-extrusion-height': ['get', 'height'] },
          }, {
            // The route badge: a plain colored dot from far away, a numbered badge from the county view in.
            id: 'fleet-dots', type: 'circle', source: 'fleet',
            paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 2.5, 9.5, 4,
              10.4, ['case', trainBadge, 19, 10], 16, ['case', trainBadge, 24, 13]],
              'circle-color': ['get', 'color'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5,
              'circle-translate': ['interpolate', ['linear'], ['zoom'], BOX_ZOOM, ['literal', [0, 0]], BOX_ZOOM + 1.5, ['literal', [0, -46]]] },
          }, {
            id: 'fleet-routes', type: 'symbol', source: 'fleet', minzoom: 10.4,
            layout: { 'text-field': ['get', 'route'], 'text-font': ['Noto Sans Medium'], 'text-allow-overlap': true, 'text-ignore-placement': true,
              // A five-letter line code (MNBNP) is set smaller so it stays inside its badge.
              'text-size': ['interpolate', ['linear'], ['zoom'], 10.4, ['case', ['>=', ['length', ['get', 'route']], 5], 8, 9], 16, ['case', ['>=', ['length', ['get', 'route']], 5], 10.5, 12]] },
            paint: { 'text-color': ['get', 'ink'],
              'text-translate': ['interpolate', ['linear'], ['zoom'], BOX_ZOOM, ['literal', [0, 0]], BOX_ZOOM + 1.5, ['literal', [0, -46]]] },
          }],
        },
      });
    } catch {
      glyphs.dispose();
      setFailed(true);
      return;
    }
    map.current = m;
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
      const near = m.queryRenderedFeatures([[point.x - 14, point.y - 14], [point.x + 14, point.y + 14]], { layers: ['fleet-dots', 'fleet-boxes'] });
      // A badge right under the tap wins over a nearer neighbor's body: the badge floats above its own bus.
      // The followed bus's badge is hidden up close (see paint below) but still answers hit tests; it must not catch taps.
      const seen = (feature: { layer: { id: string }; properties: { key?: unknown } }) =>
        feature.layer.id !== 'fleet-dots' || feature.properties.key !== follow.current || m.getZoom() < BOX_ZOOM + 1.5;
      const exact = m.queryRenderedFeatures(point, { layers: ['fleet-dots'] }).filter(seen);
      let at: FleetVehicle2 | undefined, bestD = Infinity;
      for (const feature of exact.length ? exact : near.filter(seen)) {
        const vehicle = typeof feature.properties.key === 'string' ? drawn.current.find(v => v.key === feature.properties.key) : undefined;
        if (!vehicle) continue;
        const spot = m.project([vehicle.lon, vehicle.lat]);
        const d = (spot.x - point.x) ** 2 + (spot.y - point.y) ** 2;
        if (d < bestD) { bestD = d; at = vehicle; }
      }
      setPick(at && { key: at.key, kind: at.kind, route: at.route });
      follow.current = at?.key;
      // The camera drops in behind the bus and looks the way it is heading.
      if (at) m.easeTo({ center: [at.lon, at.lat], zoom: Math.max(m.getZoom(), FOLLOW_ZOOM), pitch: FOLLOW_PITCH, bearing: bearings.get(at.key) ?? m.getBearing(), duration: preference.matches ? 0 : 1400 });
      followFrom = performance.now() + (preference.matches ? 0 : 1450);
    });
    const preference = window.matchMedia(MOTION_QUERY);
    let styleLoaded = false, frame = 0, lastDraw = -Infinity, lostTimer: ReturnType<typeof setTimeout> | undefined;
    let contextLost = false;
    const cancelFrame = () => { cancelAnimationFrame(frame); frame = 0; };
    const bearings = new Map<string, number>();
    let followFrom = 0;
    const draw = () => {
      if (!styleLoaded || document.hidden || contextLost) return;
      const source = m.getSource<GeoJSONSource>('fleet');
      if (!source) return;
      const vehicles = fleetMotion(tracks.current, liveNow(clock.current));
      const unchanged = drawn.current.length === vehicles.length && vehicles.every(({ key, kind, route, lat, lon }, i) => {
        const old = drawn.current[i];
        return old?.key === key && old.kind === kind && old.route === route && old.lat === lat && old.lon === lon;
      });
      if (!unchanged) {
        source.setData(vehicleData(vehicles));
        // A stopped bus keeps the direction it was last measured traveling.
        for (const { key } of vehicles) {
          const heading = fleetBearing(tracks.current.get(key), liveNow(clock.current));
          if (heading !== undefined) bearings.set(key, heading);
        }
        if (bearings.size > vehicles.length + 500) { const live = new Set(vehicles.map(v => v.key)); for (const key of bearings.keys()) if (!live.has(key)) bearings.delete(key); }
        const followed = follow.current && vehicles.find(v => v.key === follow.current);
        if (followed && performance.now() > followFrom) {
          // Turn with the bus a little each frame, the short way round, so corners swing instead of snapping.
          // On a phone set to less motion the map keeps the heading it had when the bus was tapped (D139).
          const heading = bearings.get(followed.key), now = m.getBearing();
          const turn = heading === undefined ? 0 : ((heading - now + 540) % 360) - 180;
          m.jumpTo({ center: [followed.lon, followed.lat], bearing: preference.matches ? now : now + turn * 0.12 });
        }
        const view = m.getBounds(), padLat = (view.getNorth() - view.getSouth()) * 0.15, padLon = (view.getEast() - view.getWest()) * 0.15;
        const inView = m.getZoom() >= BOX_ZOOM - 0.5 ? vehicles.filter(({ lat, lon }) =>
          lat > view.getSouth() - padLat && lat < view.getNorth() + padLat && lon > view.getWest() - padLon && lon < view.getEast() + padLon) : [];
        m.getSource<GeoJSONSource>('boxes')?.setData(boxData(inView, bearings));
        lastDraw = performance.now();
      }
      drawn.current = vehicles;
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
    m.on('error', event => { if (isFatalMapError(event, styleLoaded)) setFailed(true); });
    m.on('webglcontextlost', () => { contextLost = true; visibility(); });
    m.on('webglcontextrestored', () => { contextLost = false; visibility(); });
    return () => {
      refreshDraw.current = undefined;
      map.current = undefined;
      drawn.current = [];
      cancelFrame(); clearTimeout(lostTimer);
      preference.removeEventListener('change', motion);
      document.removeEventListener('visibilitychange', visibility);
      glyphs.dispose(); m.remove();
    };
  }, [failed, lang, s.locale]);

  useEffect(() => {
    const m = map.current;
    if (!m || failed) return;
    const paint = () => {
      // Up close the followed bus is its own 3D body and the panel names it, so its round badge steps aside;
      // zoomed out it keeps the badge, with a thicker ring.
      const mine: ExpressionSpecification = ['==', ['get', 'key'], picked?.key ?? ''];
      const shown: ExpressionSpecification = ['step', ['zoom'], 1, BOX_ZOOM + 1.5, ['case', mine, 0, 1]];
      m.setPaintProperty('fleet-dots', 'circle-stroke-width', ['case', mine, 4, 1.5]);
      m.setPaintProperty('fleet-dots', 'circle-opacity', shown);
      m.setPaintProperty('fleet-dots', 'circle-stroke-opacity', shown);
      // While a bus is followed, the far-off route numbers pile up unreadably along the horizon, so they step aside too.
      m.getContainer().dataset.badgeAside = picked?.key ?? ''; // for tests
      m.setPaintProperty('fleet-routes', 'text-opacity', picked ? ['step', ['zoom'], 1, BOX_ZOOM + 1.5, 0] : 1);
    };
    // isStyleLoaded() is false whenever tiles are still arriving (always, right after the camera moves to a bus), so ask for the
    // layer itself. Without it the style is still to come, and one waiting paint is dropped when another bus is picked: it used
    // to wait for every tile, then put the round badge back on the front of the followed bus.
    if (m.getLayer('fleet-dots')) { paint(); return; }
    void m.once('style.load', paint);
    return () => { m.off('style.load', paint); };
  }, [picked?.key, failed]);

  function zoomTo(next: Area) {
    const m = map.current;
    if (!m) return;
    setArea(next);
    follow.current = undefined;
    const duration = reduced ? 0 : 650;
    setPick(undefined);
    if (next === 'bergen') m.flyTo({ ...BERGEN, bearing: 0, duration });
    // The top and bottom of the map lie under the logo and the buttons.
    else m.fitBounds(next === 'north' ? NORTH_NJ : ALL_NJ, { padding: { top: 70, bottom: 130, left: 22, right: 22 }, duration, bearing: 0, pitch: next === 'north' ? 45 : 30 });
  }

  function stopFollowing() {
    follow.current = undefined;
    setPick(undefined);
    map.current?.easeTo({ bearing: 0, pitch: PITCH, zoom: Math.min(map.current.getZoom(), 15.5), duration: reduced ? 0 : 900 });
  }
  // Speed is its average over the last two minutes, the one it is drawn moving at.
  const track = picked && tracks.current.get(picked.key), mph = track?.step && track.metersPerMs * 1000 * 2.23694;

  // "Bus 165 · NJ Transit update 9 seconds ago": the name in bold, the source and age on a line of their own.
  const pickedText = picked && pickedSource ? s.picked(picked.kind, (picked.kind === 'train' && railLineByCode(picked.route)?.name) || bundledMapLabel(picked.route),
    Math.max(0, Math.round((time - picked.at) / 1000)), sourceName(pickedSource.source)) : '';
  const split = pickedText.lastIndexOf(' · '), pickedName = pickedText.slice(0, split), pickedAge = pickedText.slice(split + 3);

  return <section className="card live-map">
    <h1 className="sr-only">{s.title}</h1>
    {failed ? <div className="map-failed"><p className="warn small" role="note">{s.failed}</p>
      <button type="button" className="ghost" onClick={() => { resetMapProtocol(); setFailed(false); }}>{mapStrings[lang].retry}</button></div>
      : <div ref={mapElement} className="route-map live-map-canvas" role="region" aria-label={s.title} />}
    <div className="live-map-bottom">
      {!picked && pick && <div className="live-map-follow">
        {/* With no live vehicle at all the count line already says so; the bus is not singled out as "not reporting". */}
        <div><p className="live-map-picked" role="status">{s.gone(pick.kind, (pick.kind === 'train' && railLineByCode(pick.route)?.name) || bundledMapLabel(pick.route), fresh.length > 0)}</p></div>
        <button type="button" className="ghost" onClick={stopFollowing}>{s.stop}</button>
      </div>}
      {picked && pickedSource && <div className="live-map-follow">
        <span className="live-map-badge" aria-hidden="true" style={{ background: vehicleColor(picked.kind, picked.route),
          color: picked.kind === 'train' ? inkOn(vehicleColor(picked.kind, picked.route)) : undefined }}>{bundledMapLabel(picked.route)}</span>
        <div>
          <p className="live-map-picked" role="status">{pickedName}<span className="sr-only"> · </span><span className="live-map-source">{pickedAge}</span></p>
          <p className="small live-map-speed">{mph === undefined ? s.unmeasured : mph < 2 ? s.stopped : s.moving(Math.round(mph))}</p>
          {picked.load && <p className="small live-map-load">{s.load[picked.load]}</p>}
        </div>
        <button type="button" className="ghost" onClick={stopFollowing}>{s.stop}</button>
      </div>}
      {!failed && !pick && <div className="choice-list" role="group" aria-label={s.zoom}>
        {AREAS.map(key => <button key={key} type="button" className="chip" aria-pressed={area === key} onClick={() => zoomTo(key)}>{s[key]}</button>)}
      </div>}
      <p className="small live-map-count" role="status">{state === 'loading' ? s.loading : fresh.length && packet
        ? s.counts(counts, [...new Set(Object.values(packet.sources).map(({ source }) => sourceName(source)))].join(', '),
          formatTime12(Math.max(...fresh.map(vehicle => vehicle.at)), 'America/New_York', lang))
          + ` ${s.estimate}`
        : s.none}</p>
    </div>
  </section>;
}
