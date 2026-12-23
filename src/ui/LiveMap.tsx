import { layers, namedFlavor } from '@protomaps/basemaps';
import type { FeatureCollection, LineString, Point } from 'geojson';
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
/** How much of the measured path behind a moving vehicle is drawn as its tail. */
const TAIL_MS = 25_000;
const NORTH_NJ: LngLatBoundsLike = [[-75.22, 40.48], [-73.89, 41.38]];
const ALL_NJ: LngLatBoundsLike = [[-75.57, 38.92], [-73.89, 41.37]];
const AREAS = ['bergen', 'north', 'nj'] as const;
type Area = typeof AREAS[number];
const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const DRAW_INTERVAL_MS = 100;
const ATTRIBUTION = '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

function vehicleData(vehicles: readonly FleetVehicle[]): FeatureCollection<Point> {
  return { type: 'FeatureCollection', features: vehicles.map(({ key, kind, route, lat, lon }) => ({
    type: 'Feature', properties: { key, kind, route: bundledMapLabel(route) }, geometry: { type: 'Point', coordinates: [lon, lat] },
  })) };
}

/** A fading tail behind each moving vehicle, along the direction it was last measured traveling. */
function tailData(vehicles: readonly FleetVehicle[], tracks: FleetMotion): FeatureCollection<LineString> {
  return { type: 'FeatureCollection', features: vehicles.flatMap(({ key, kind, lat, lon }) => {
    const velocity = tracks.get(key)?.velocity;
    if (!velocity || (!velocity.lat && !velocity.lon)) return [];
    return [{ type: 'Feature' as const, properties: { kind },
      geometry: { type: 'LineString' as const, coordinates: [[lon - velocity.lon * TAIL_MS, lat - velocity.lat * TAIL_MS], [lon, lat]] } }];
  }) };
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
    const flavor = namedFlavor('dark');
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
        minZoom: 5, maxZoom: 17, maxPitch: 60, dragRotate: false, touchPitch: false, renderWorldCopies: false,
        // Clamp the center, so even a wide, short window can show the whole state.
        transformConstrain: (center, zoom) => ({ center: new LngLat(
          Math.max(-75.8, Math.min(-73.6, center.lng)), Math.max(38.7, Math.min(41.6, center.lat)),
        ), zoom: Math.max(5, Math.min(17, zoom)) }),
        attributionControl: { compact: true }, locale: s.locale,
        style: {
          version: 8, glyphs: glyphs.url, sprite: `${base}map/sprites/dark`,
          sources: {
            // The coarser tiles fill the margins of wide views beyond the zoom-7 tiles.
            overview: { type: 'vector', tiles: [`${tiles}/{z}/{x}/{y}`], maxzoom: 4, attribution: ATTRIBUTION },
            // These two zoom-7 tiles predate clipping to the detailed archive bounds and cover all of NJ.
            statewide: { type: 'vector', tiles: [`${tiles}/{z}/{x}/{y}`], maxzoom: 7, attribution: ATTRIBUTION },
            protomaps: { type: 'vector', url: tiles, attribution: ATTRIBUTION },
            fleet: { type: 'geojson', data: vehicleData([]), maxzoom: 12 },
            tails: { type: 'geojson', data: tailData([], new Map()), lineMetrics: true },
          },
          layers: [...overview, ...statewide, ...detail, {
            // Standing buildings, taller ones a brighter blue (heights from the map file; none on record = one low storey).
            id: 'buildings-3d', type: 'fill-extrusion', source: 'protomaps', 'source-layer': 'buildings', minzoom: 12,
            paint: {
              'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'height'], 8], 0, '#1b3358', 60, '#2c5596', 250, '#4f8be0'],
              'fill-extrusion-height': ['coalesce', ['get', 'height'], 8],
              'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
              'fill-extrusion-opacity': 0.85,
            },
          }, {
            id: 'fleet-tails', type: 'line', source: 'tails', layout: { 'line-cap': 'round' },
            paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 12, 4, 16, 7],
              'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, 'rgba(90,200,255,0)', 1, 'rgba(90,200,255,0.85)'] },
          }, {
            id: 'fleet-glow', type: 'circle', source: 'fleet',
            paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 6, 12, 14, 16, 22], 'circle-blur': 1,
              'circle-color': ['match', ['get', 'kind'], 'lightrail', '#ffc43a', '#5ac8ff'], 'circle-opacity': 0.55 },
          }, {
            id: 'fleet-dots', type: 'circle', source: 'fleet',
            paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 2, 12, 4, 16, 6],
              'circle-color': ['match', ['get', 'kind'], 'lightrail', '#ffe19a', '#eaf8ff'],
              'circle-stroke-color': ['match', ['get', 'kind'], 'lightrail', '#ffc43a', '#5ac8ff'], 'circle-stroke-width': 1.3 },
          }, {
            id: 'fleet-routes', type: 'symbol', source: 'fleet', minzoom: 12,
            layout: { 'text-field': ['get', 'route'], 'text-font': ['Noto Sans Medium'], 'text-size': 12, 'text-offset': [0, 1.15], 'text-anchor': 'top' },
            paint: { 'text-color': '#ffffff', 'text-halo-color': '#06101f', 'text-halo-width': 1.6 },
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
    m.on('movestart', event => { if (event.originalEvent) setArea(undefined); });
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
    });
    const preference = window.matchMedia(MOTION_QUERY);
    let styleLoaded = false, frame = 0, lastDraw = -Infinity, lostTimer: ReturnType<typeof setTimeout> | undefined;
    let contextLost = false;
    const cancelFrame = () => { cancelAnimationFrame(frame); frame = 0; };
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
        m.getSource<GeoJSONSource>('tails')?.setData(tailData(vehicles, tracks.current));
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
    const paint = () => m.setPaintProperty('fleet-dots', 'circle-stroke-width', ['case', ['==', ['get', 'key'], picked?.key ?? ''], 4, 1.3]);
    if (m.isStyleLoaded()) paint(); else void m.once('style.load', paint);
  }, [picked?.key, failed]);

  function zoomTo(next: Area) {
    const m = map.current;
    if (!m) return;
    setArea(next);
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
