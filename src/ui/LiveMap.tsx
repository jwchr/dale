import { layers, namedFlavor } from '@protomaps/basemaps';
import type { Feature, FeatureCollection, Point, Polygon } from 'geojson';
import { LngLat, Map as MapLibreMap, NavigationControl, type GeoJSONSource, type LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { liveNow } from '../data/appClock';
import type { FleetVehicle } from '../domain/fleet';
import { fleetMotion, isFreshFleetFix, startFleetMotion, type FleetMotion } from '../domain/fleetMotion';
import { formatTime12 } from '../domain/time';
import type { Lang } from './i18n';
import { liveMapStrings } from './liveMapStrings';
import { isFatalMapError } from './mapErrors';
import { mapGlyphs } from './mapGlyphs';
import { ensureMapProtocol, resetMapProtocol } from './mapProtocol';
import { bundledLabelLayers, bundledMapLabel, MAP_FILE } from './mapStyle';
import { mapStrings } from './mapStrings';
import { useFleet } from './useFleet';
import './liveMap.css';

const PITCH = 58;
const BERGEN = { center: [-74.05, 40.89] as [number, number], zoom: 10.6, pitch: PITCH };
const NORTH_NJ: LngLatBoundsLike = [[-75.22, 40.48], [-73.89, 41.38]];
const ALL_NJ: LngLatBoundsLike = [[-75.57, 38.92], [-73.89, 41.37]];
/** Standing buses are drawn larger than life so they read on a phone: 19 m long, 4.4 m wide, 5.4 m tall. */
const BUS = { half: 13, halfWide: 3, lower: 3, band: 5.4, top: 7.4 };
const BOX_ZOOM = 14;
const FOLLOW_ZOOM = 17.6;
/** One steady color per route, so the same route is the same color all day. */
const ROUTE_COLORS = ['#b933ad', '#0039a6', '#ee352e', '#ff6319', '#00933c', '#996633', '#6cbe45', '#a7a9ac', '#00a1de', '#c60c30'];
const RAIL_COLOR = '#f2a900';
function routeColor(route: string) {
  let hash = 0;
  for (const c of route) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return ROUTE_COLORS[hash % ROUTE_COLORS.length];
}
const AREAS = ['bergen', 'north', 'nj'] as const;
type Area = typeof AREAS[number];
const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const DRAW_INTERVAL_MS = 50;
const ATTRIBUTION = '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

function vehicleData(vehicles: readonly FleetVehicle[]): FeatureCollection<Point> {
  return { type: 'FeatureCollection', features: vehicles.map(({ key, kind, route, lat, lon }) => ({
    type: 'Feature', properties: { key, kind, route: bundledMapLabel(route), color: kind === 'lightrail' ? RAIL_COLOR : routeColor(route) },
    geometry: { type: 'Point', coordinates: [lon, lat] },
  })) };
}

/** A standing bus for each vehicle, turned to its measured direction of travel. */
function boxData(vehicles: readonly FleetVehicle[], bearings: ReadonlyMap<string, number>): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const { key, kind, lat, lon } of vehicles) {
    // A bus that has not moved since the screen opened has no measured direction yet; it stands facing north until it does.
    const bearing = bearings.get(key) ?? 0;
    const rad = bearing * Math.PI / 180, perLat = 1 / 111_320, perLon = 1 / (111_320 * Math.cos(lat * Math.PI / 180));
    const corner = (along: number, across: number): [number, number] => [
      lon + (along * Math.sin(rad) + across * Math.cos(rad)) * perLon,
      lat + (along * Math.cos(rad) - across * Math.sin(rad)) * perLat,
    ];
    const box = (half: number, halfWide: number) => {
      const first = corner(half, halfWide);
      return [first, corner(half, -halfWide), corner(-half, -halfWide), corner(-half, halfWide), first];
    };
    const ring = box(BUS.half, BUS.halfWide);
    // Light rail keeps one color; a bus wears the NJ Transit paint (D116): white body, black windows, blue, purple and orange stripes.
    const slabs: readonly (readonly [number, number, string, number[][]])[] = kind === 'lightrail'
      ? [[0.5, BUS.lower, RAIL_COLOR, ring], [BUS.lower, BUS.band, '#2b3340', ring], [BUS.band, BUS.top, '#f4f6f8', ring]]
      : [
        [0.3, 0.8, '#1b1f26', ring], [0.8, 2.4, '#ffffff', ring],
        [2.4, 2.8, '#f47b20', ring], [2.8, 3.2, '#b5338a', ring], [3.2, 3.6, '#0a3d91', ring],
        [3.6, 5.6, '#12161c', ring], [5.6, BUS.top, '#ffffff', ring],
        [BUS.top, BUS.top + 0.6, '#59616d', box(BUS.half * 0.45, BUS.halfWide * 0.6)],
      ];
    for (const [base, height, paint, shape] of slabs) {
      features.push({ type: 'Feature', properties: { key, base, height, color: paint }, geometry: { type: 'Polygon', coordinates: [shape] } });
    }
  }
  return { type: 'FeatureCollection', features };
}

export default function LiveMap({ api, lang, now }: { api: string; lang: Lang; now: number }) {
  const { packet, previous, state } = useFleet(api, now);
  const s = liveMapStrings[lang];
  const time = liveNow(now);
  const fresh = packet?.vehicles.filter(vehicle => isFreshFleetFix(vehicle.at, time)) ?? [];
  const buses = fresh.filter(vehicle => vehicle.kind === 'bus').length;
  const [reduced, setReduced] = useState(() => window.matchMedia(MOTION_QUERY).matches);
  const [area, setArea] = useState<Area>();
  const [failed, setFailed] = useState(false);
  const [pickedKey, setPickedKey] = useState<string>();
  const picked = fresh.find(vehicle => vehicle.key === pickedKey);
  const mapElement = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap | undefined>(undefined);
  const clock = useRef(now);
  const tracks = useRef<FleetMotion>(new Map());
  const drawn = useRef<FleetVehicle[]>([]);
  const refreshDraw = useRef<() => void>(undefined);
  const follow = useRef<string | undefined>(undefined);
  const priorPacket = useRef(packet);
  useLayoutEffect(() => {
    clock.current = now;
    if (priorPacket.current !== packet) {
      tracks.current = startFleetMotion(previous, packet, liveNow(now), tracks.current, drawn.current);
      priorPacket.current = packet;
    }
    refreshDraw.current?.();
  }, [packet, previous, now, fresh.length]);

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
        minZoom: 5, maxZoom: 18.5, maxPitch: 66, dragRotate: false, touchPitch: false, renderWorldCopies: false,
        // Clamp the center, so even a wide, short window can show the whole state.
        transformConstrain: (center, zoom) => ({ center: new LngLat(
          Math.max(-75.8, Math.min(-73.6, center.lng)), Math.max(38.7, Math.min(41.6, center.lat)),
        ), zoom: Math.max(5, Math.min(18.5, zoom)) }),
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
            paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 2.5, 9.5, 4, 10.4, 10, 16, 13],
              'circle-color': ['get', 'color'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5,
              'circle-translate': ['interpolate', ['linear'], ['zoom'], BOX_ZOOM, ['literal', [0, 0]], BOX_ZOOM + 1.5, ['literal', [0, -46]]] },
          }, {
            id: 'fleet-routes', type: 'symbol', source: 'fleet', minzoom: 10.4,
            layout: { 'text-field': ['get', 'route'], 'text-font': ['Noto Sans Medium'], 'text-allow-overlap': true, 'text-ignore-placement': true,
              'text-size': ['interpolate', ['linear'], ['zoom'], 10.4, 9, 16, 12] },
            paint: { 'text-color': '#ffffff',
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
    m.on('movestart', event => { if (event.originalEvent) { setArea(undefined); follow.current = undefined; } });
    m.on('zoomend', () => { lastDraw = -Infinity; drawn.current = []; refreshDraw.current?.(); });
    // A fingertip is wider than a dot: take the nearest dot within 14 px of the tap.
    m.on('click', ({ point }) => {
      const near = m.queryRenderedFeatures([[point.x - 14, point.y - 14], [point.x + 14, point.y + 14]], { layers: ['fleet-dots'] });
      let best: string | undefined, bestD = Infinity;
      for (const feature of near) {
        if (feature.geometry.type !== 'Point' || typeof feature.properties.key !== 'string') continue;
        const at = m.project(feature.geometry.coordinates as [number, number]);
        const d = (at.x - point.x) ** 2 + (at.y - point.y) ** 2;
        if (d < bestD) { bestD = d; best = feature.properties.key; }
      }
      setPickedKey(best);
      follow.current = best;
      const at = best && drawn.current.find(v => v.key === best);
      if (at) m.easeTo({ center: [at.lon, at.lat], zoom: Math.max(m.getZoom(), FOLLOW_ZOOM), pitch: 62, duration: preference.matches ? 0 : 1400 });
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
      const vehicles = fleetMotion(tracks.current, liveNow(clock.current), preference.matches);
      const unchanged = drawn.current.length === vehicles.length && vehicles.every(({ key, kind, route, lat, lon }, i) => {
        const old = drawn.current[i];
        return old?.key === key && old.kind === kind && old.route === route && old.lat === lat && old.lon === lon;
      });
      if (!unchanged) {
        source.setData(vehicleData(vehicles));
        // A stopped bus keeps the direction it was last measured traveling.
        for (const { key } of vehicles) {
          const velocity = tracks.current.get(key)?.velocity;
          if (velocity && (velocity.lat || velocity.lon)) {
            bearings.set(key, Math.atan2(velocity.lon * Math.cos(tracks.current.get(key)!.fix.lat * Math.PI / 180), velocity.lat) * 180 / Math.PI);
          }
        }
        if (bearings.size > vehicles.length + 500) { const live = new Set(vehicles.map(v => v.key)); for (const key of bearings.keys()) if (!live.has(key)) bearings.delete(key); }
        m.getSource<GeoJSONSource>('boxes')?.setData(boxData(m.getZoom() >= BOX_ZOOM - 0.5 ? vehicles : [], bearings));
        const followed = follow.current && vehicles.find(v => v.key === follow.current);
        if (followed && performance.now() > followFrom) m.jumpTo({ center: [followed.lon, followed.lat] });
        lastDraw = performance.now();
      }
      drawn.current = vehicles;
    };
    const animate = (time: number) => {
      frame = 0;
      if (document.hidden || preference.matches || contextLost) return;
      if (time - lastDraw >= DRAW_INTERVAL_MS) draw();
      if (drawn.current.length) frame = requestAnimationFrame(animate);
    };
    const refresh = () => {
      cancelFrame(); draw();
      if (!document.hidden && !contextLost && !preference.matches && drawn.current.length) frame = requestAnimationFrame(animate);
    };
    refreshDraw.current = refresh;
    const visibility = () => {
      clearTimeout(lostTimer);
      if (contextLost && !document.hidden) lostTimer = setTimeout(() => setFailed(true), 5000);
      refresh();
    };
    const motion = () => { setReduced(preference.matches); refresh(); };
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
    const paint = () => m.setPaintProperty('fleet-dots', 'circle-stroke-width', ['case', ['==', ['get', 'key'], picked?.key ?? ''], 4, 1.5]);
    if (m.isStyleLoaded()) paint(); else void m.once('style.load', paint);
  }, [picked?.key, failed]);

  function zoomTo(next: Area) {
    const m = map.current;
    if (!m) return;
    setArea(next);
    follow.current = undefined;
    const duration = reduced ? 0 : 650;
    if (next === 'bergen') m.flyTo({ ...BERGEN, duration });
    else m.fitBounds(next === 'north' ? NORTH_NJ : ALL_NJ, { padding: 22, duration, pitch: next === 'north' ? 45 : 30 });
  }

  return <section className="card live-map">
    <h1>{s.title}</h1>
    <p className="small live-map-count" role="status">{state === 'loading' ? s.loading : fresh.length && packet
      ? s.counts(buses, fresh.length - buses, packet.source, formatTime12(Math.max(...fresh.map(vehicle => vehicle.at)), 'America/New_York', lang))
        + (reduced ? '' : ` ${s.estimate}`)
      : s.none}</p>
    {failed ? <div className="map-failed"><p className="warn small" role="note">{s.failed}</p>
      <button type="button" className="ghost" onClick={() => { resetMapProtocol(); setFailed(false); }}>{mapStrings[lang].retry}</button></div>
      : <>
        <div className="choice-list" role="group" aria-label={s.zoom}>
          {AREAS.map(key => <button key={key} type="button" className="chip" aria-pressed={area === key} onClick={() => zoomTo(key)}>{s[key]}</button>)}
        </div>
        <div ref={mapElement} className="route-map live-map-canvas" role="region" aria-label={s.title} />
        {picked && packet && <p className="small live-map-picked" role="status">
          {s.picked(picked.kind, bundledMapLabel(picked.route), Math.max(0, Math.round((time - picked.at) / 1000)), packet.source)}</p>}
      </>}
  </section>;
}
