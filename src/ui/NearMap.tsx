// Find a stop (Jeff, Dec 4): a small map of the nearest stops and the rider's GPS dot, numbered to match the list.
// Same self-hosted map file, fonts and icons as RouteMap; the position stays in screen memory, never stored or sent.
import { layers, namedFlavor } from '@protomaps/basemaps';
import { addProtocol, Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { Protocol } from 'pmtiles';
import { useEffect, useRef, useState } from 'react';
import { bundledLabelLayers } from './mapStyle';
import { isFatalMapError } from './mapErrors';
import { mapGlyphs } from './mapGlyphs';
import { MAP_FILE } from './RouteMap';

let protocolAdded = false;

export interface NearMapProps { you: { lat: number; lon: number }; stops: { id: string; lat: number; lon: number }[]; dark: boolean; label: string; controls: { title: string; credits: string; feedback: string }; failedText: string; onPin: (index: number) => void; onFail?: () => void }

export default function NearMap({ you, stops, dark, label, controls, failedText, onPin, onFail }: NearMapProps) {
  const [failed, setFailed] = useState(false);
  const fail = useRef(onFail);
  fail.current = onFail;
  // The list drops its map numbers once the map is gone (they would point at nothing).
  useEffect(() => { if (failed) fail.current?.(); }, [failed]);
  const el = useRef<HTMLElement>(null);
  const pin = useRef(onPin);
  pin.current = onPin;
  useEffect(() => {
    if (failed || !el.current) return;
    if (!protocolAdded) { setWorkerUrl(workerUrl); addProtocol('pmtiles', new Protocol().tile); protocolAdded = true; }
    const base = new URL(import.meta.env.BASE_URL, location.href).href;
    const flavor = dark ? 'dark' : 'light';
    const glyphs = mapGlyphs(base, () => {});
    const points = [you, ...stops];
    const lons = points.map(p => p.lon), lats = points.map(p => p.lat);
    let m: MapLibreMap;
    try {
      m = new MapLibreMap({
        container: el.current,
        style: {
          version: 8, glyphs: glyphs.url, sprite: `${base}map/sprites/${flavor}`,
          sources: { protomaps: { type: 'vector', url: `pmtiles://${base}${MAP_FILE}`,
            attribution: '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
          layers: bundledLabelLayers(layers('protomaps', namedFlavor(flavor), { lang: 'en' })),
        },
        bounds: [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        fitBoundsOptions: { padding: 28, maxZoom: 17 },
        // The map's own control labels follow the app language (English and Spanish for every string).
        locale: { 'Map.Title': controls.title, 'AttributionControl.ToggleAttribution': controls.credits, 'AttributionControl.MapFeedback': controls.feedback },
        maxZoom: 18, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
      });
    } catch { glyphs.dispose(); setFailed(true); return; }
    let styleLoaded = false;
    m.on('error', e => { if (isFatalMapError(e, styleLoaded)) setFailed(true); });
    m.on('webglcontextlost', () => setFailed(true));
    m.touchZoomRotate.disableRotation();
    m.on('style.load', () => {
      styleLoaded = true;
      m.addSource('you', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [you.lon, you.lat] } } });
      m.addSource('pins', { type: 'geojson', data: { type: 'FeatureCollection', features: stops.map((s, i) => ({ type: 'Feature', properties: { n: String(i + 1), i }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) } });
      m.addLayer({ id: 'you', type: 'circle', source: 'you', paint: { 'circle-radius': 8, 'circle-color': '#1a73e8', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
      m.addLayer({ id: 'pins', type: 'circle', source: 'pins', paint: { 'circle-radius': 14, 'circle-color': '#2f5d3a', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } });
      m.addLayer({ id: 'pin-numbers', type: 'symbol', source: 'pins', layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Medium'], 'text-size': 13, 'text-allow-overlap': true }, paint: { 'text-color': '#ffffff' } });
      m.on('click', 'pins', e => { const i = e.features?.[0]?.properties?.i; if (typeof i === 'number') pin.current(i); });
      m.on('mouseenter', 'pins', () => { m.getCanvas().style.cursor = 'pointer'; });
      m.on('mouseleave', 'pins', () => { m.getCanvas().style.cursor = ''; });
      // Where each numbered pin landed on screen, so tests can tap a real pin (positions only, nothing about the rider).
      m.once('idle', () => { if (el.current) el.current.dataset.pins = stops.map(s => { const p = m.project([s.lon, s.lat]); return `${Math.round(p.x)},${Math.round(p.y)}`; }).join(' '); });
    });
    return () => { glyphs.dispose(); m.remove(); };
  }, [dark, failed, controls.title, controls.credits, controls.feedback, you.lat, you.lon, stops.map(s => s.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps

  if (failed) return <p className="warn small" role="note">{failedText}</p>;
  return <section className="route-map near-map" ref={el} aria-label={label} />;
}
