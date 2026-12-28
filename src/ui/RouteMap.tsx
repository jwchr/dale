import { bundledLabelLayers, bundledStopLabel, MAP_FILE, transitContextLayers } from './mapStyle';
import { isFatalMapError } from './mapErrors';
import { mapGlyphs } from './mapGlyphs';
import { ensureMapProtocol, resetMapProtocol } from './mapProtocol';
import type { MapStrings } from './mapStrings';
import { leadPadding } from './leadPadding';
// The ride on a street map (owner decision 2026-11-04: self-hosted OpenStreetMap). Everything is served
// from Dale's own site: the North Jersey and Manhattan map file (Protomaps build of OpenStreetMap data,
// ODbL), the fonts (Noto, OFL) and icons (MIT); no tile company sees what the rider looks at.
// Loaded on demand (it is large), and only where stops have coordinates.
import { layers, namedFlavor } from '@protomaps/basemaps';
import { Map as MapLibreMap, Marker, NavigationControl, type GeoJSONSource, type LayerSpecification } from 'maplibre-gl';
// The map draws in a background worker; Vite builds it as its own module file next to the app.
import type { Feature, FeatureCollection } from 'geojson';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import { liveNow, serverNow } from '../data/appClock';
import { glideAt, glideMeters, glideTime, quietSpot } from '../domain/busGlide';
import { driveSpot, startDrive, type Drive, type Heading, type Line } from '../domain/deadReckon';
import { fleetMotion, startFleetMotion, type FleetMotion } from '../domain/fleetMotion';
import type { MapRoads } from '../domain/mapRoads';
import { FLEET_MAX_AGE_MS, type FleetPacket2, type FleetVehicle2 } from '../domain/fleet';
import { TILT_MAX_PITCH, TILT_PITCH, TILT_ZOOM, bearingBetween, onMap, tiltStart, tripBearing } from '../domain/mapTilt';
import { BUS_PICTURE_PX, drawBusPicture } from './busPicture';
import { drawSmallBus, SMALL_BUS } from './SmallBus';

/** What the file covers; the map cannot be panned far outside it. */
/** How long Android gets to give the map's graphics back before the map says it cannot load. */
const CONTEXT_RESTORE_MS = 5000;
const COVERS: [number, number, number, number] = [-74.25, 40.7, -73.9, 41.1];

export interface MapStop { id: string; city?: string; lat: number; lon: number; name: string; current?: boolean; state: 'passed' | 'next' | 'alight' | 'ahead' }
export interface RouteMapProps { stops: MapStop[]; /** A stale bus is drawn gray, without the glow, where it was last drawn driving, or else at its last reported spot. */ bus?: { lat: number; lon: number; /** Set once GPS went quiet: the trip and the time of its last report, so the place it stands is never another bus's. */ stale?: string; /** Where the bus really is, but not yet on this trip: never placed between its stops. */ offTrip?: boolean; /** Its road, speed and report time: the bus keeps driving between reports (Dale's estimate). */ drive?: Heading }; /** Other reporting buses on Dale's routes, each with its route number. */ others?: OtherBus[]; /** The rider's own phone position, opt-in, never sent. */ you?: { lat: number; lon: number; stale?: boolean }; dark: boolean; label: string; failedText: string; text: MapStrings; presentation?: 'street' | 'transit'; /** Bus check: no view or camera buttons, just the map. */ simple?: boolean; /** The catch screen: stay close on the bus as it drives. */ chase?: boolean; /** The road the trip takes, instead of straight lines from stop to stop. */ path?: Line; /** Dale's clock, for a bus that drives between reports. */ now?: number; /** The roads of Dale's routes, for the other buses. */ roads?: MapRoads }
export interface OtherBus { lat: number; lon: number; route: string; /** With these two the dot drives on between reports. */ trip?: string; observedAt?: number }
/** Close enough to read street names and see the major roads (D98). Turned a little, so the bus shows its side and not only its back. */
const CHASE_ZOOM = 14.8, CHASE_PITCH = 58, CHASE_TURN = -35;
const FRAME_MS = 30, OTHERS_FRAME_MS = 100;


/** Following the bus (owner, #155): the dot sits off-centre, away from where the route goes next, so more of the
 *  route ahead stays on screen. Screen padding only; the bus position itself is drawn exactly where it was reported. */
function followBus(m: MapLibreMap, bus: { lat: number; lon: number }, stops: MapStop[], zoom: number, tilt?: { pitch: number; bearing: number }) {
  // Turn the camera first, so the lead below is measured on the view the rider will see.
  if (tilt) m.jumpTo(tilt);
  const target = stops.filter(s => s.state !== 'passed').slice(0, 4).at(-1);
  const { clientWidth: w, clientHeight: h } = m.getContainer();
  const padding = target ? leadPadding(m.project([bus.lon, bus.lat]), m.project([target.lon, target.lat]), w, h) : leadPadding({ x: 0, y: 0 }, { x: 0, y: 0 }, w, h);
  m.jumpTo({ center: [bus.lon, bus.lat], zoom, padding });
}

export default function RouteMap({ stops, bus, others, you, dark, label, failedText, text, presentation = 'street', simple = false, chase = false, path, now, roads }: RouteMapProps) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { if (failed) resetMapProtocol(); }, [failed]);
  /** The tilted view with standing buildings (D110): the street map. The plain transit map stays flat. */
  const tilted = presentation === 'street';
  const [view, setView] = useState<'bus' | 'route' | 'manual'>(bus && (!simple || chase) ? 'bus' : tilted && !simple ? 'manual' : 'route');
  const following = useRef(!simple || chase);
  /** Bus check: frame the bus and the rider's stop once, when GPS first arrives, unless the rider has moved the map. */
  const framedBus = useRef(!!bus);
  const drawn = useRef({ stops: '', bus: '' });
  /** Where the bus dot is drawn right now, and the running glide between two reports. */
  const shown = useRef<RouteMapProps['bus']>(undefined);
  const glide = useRef(0);
  const driving = useRef<Drive>(undefined);
  const marker = useRef<{ pin: Marker; canvas: HTMLCanvasElement; drawn: string }>(undefined);
  const heading = useRef<number>(undefined);
  const clock = useRef(now);
  clock.current = now;
  const appNow = () => clock.current === undefined ? serverNow(Date.now()) : liveNow(clock.current);
  const stopGlide = () => { if (glide.current && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(glide.current); glide.current = 0; };
  useEffect(() => stopGlide, []); // eslint-disable-line react-hooks/exhaustive-deps
  const camera = useRef<{ center: [number, number]; zoom: number; tilt?: { pitch: number; bearing: number } } | undefined>(undefined);
  const el = useRef<HTMLElement>(null);
  const map = useRef<MapLibreMap | undefined>(undefined);
  /** The map whose style, and so its own layers, are ready. */
  const loaded = useRef<MapLibreMap | undefined>(undefined);
  const tracks = useRef<FleetMotion>(new Map());
  const drawnOthers = useRef<FleetVehicle2[]>([]);
  const allOthers = useRef<readonly OtherBus[]>([]);
  const latest = useRef({ stops, bus, you, path });
  latest.current = { stops, bus, you, path };

  useEffect(() => {
    if (failed || !el.current) return;
    ensureMapProtocol();
    const base = new URL(import.meta.env.BASE_URL, location.href).href;
    const flavor = presentation === 'transit' ? 'light' : dark ? 'dark' : 'light';
    const inkDark = flavor === 'dark';
    const baseLayers = bundledLabelLayers(layers('protomaps', namedFlavor(flavor), { lang: 'en' }));
    // Bus check frames just the bus and the rider's stop; elsewhere the whole route.
    const mine = stops.find(s => s.state === 'next');
    const flatLayers = presentation === 'street' ? baseLayers : transitContextLayers(baseLayers);
    // Buildings stand up from the street, in blues (owner's pick), under every label.
    const firstLabel = flatLayers.findIndex(l => l.type === 'symbol');
    const contextLayers = !tilted ? flatLayers : [...flatLayers.slice(0, firstLabel < 0 ? flatLayers.length : firstLabel), BUILDINGS_3D, ...flatLayers.slice(firstLabel < 0 ? flatLayers.length : firstLabel)];
    const saved = camera.current, target = bus ?? mine ?? stops.find(s => s.state !== 'passed') ?? stops[0];
    const start = saved ? { center: saved.center, zoom: saved.zoom, ...(tilted ? saved.tilt ?? { pitch: TILT_PITCH, bearing: tripBearing(stops) } : {}) }
      // Tilted: start close on the bus, or on the rider's stop while no bus reports. Bus check frames bus and stop instead.
      : chase && tilted && target ? { center: [target.lon, target.lat] as [number, number], zoom: CHASE_ZOOM, pitch: CHASE_PITCH, bearing: tripBearing(stops) + CHASE_TURN }
      : tilted && !(simple && bus && mine) ? tiltStart(stops, bus) : undefined;
    const framed = simple && bus && mine ? [bus, mine] : stops;
    const lons = framed.map((s) => s.lon), lats = framed.map((s) => s.lat);
    const container = el.current;
    let recoverableErrors = 0;
    container.dataset.mapErrors = '0';
    const countFailure = () => { container.dataset.mapErrors = String(++recoverableErrors); };
    const glyphs = mapGlyphs(base, countFailure);
    let m: MapLibreMap;
    try {
      m = new MapLibreMap({
      container: el.current,
      style: {
        version: 8,
        glyphs: glyphs.url,
        sprite: `${base}map/sprites/${flavor}`,
        sources: {
          protomaps: {
            type: 'vector', url: `pmtiles://${base}${MAP_FILE}`,
            attribution: '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
          },
        },
        layers: contextLayers,
      },
      ...(start ? start : bus && !simple ? { center: [bus.lon, bus.lat] as [number, number], zoom: 13.5 }
        : { bounds: [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]] as [[number, number], [number, number]], fitBoundsOptions: { padding: tilted ? TILT_FRAME : 36, maxZoom: tilted ? TILT_ZOOM : 14, ...(tilted ? { bearing: tripBearing(stops) } : {}) }, ...(tilted ? { pitch: TILT_PITCH } : {}) }),
      maxBounds: [[COVERS[0] - 0.08, COVERS[1] - 0.06], [COVERS[2] + 0.08, COVERS[3] + 0.06]],
      maxZoom: 17,
      attributionControl: { compact: true },
      dragRotate: tilted,
      pitchWithRotate: tilted,
      touchPitch: tilted,
      maxPitch: tilted ? TILT_MAX_PITCH : 60,
      });
    } catch {
      glyphs.dispose();
      // No WebGL (an old phone, or graphics turned off): say so and leave the rest of ride mode alone.
      setFailed(true);
      return;
    }
    let styleLoaded = false;
    // Count only, without retaining/logging URLs, feature IDs, coordinates or error payloads.
    m.on('error', event => {
      if (isFatalMapError(event, styleLoaded)) setFailed(true);
      else countFailure();
    });
    // Android drops the map's graphics when Dale goes to the background or memory runs low, then usually gives them
    // back. Only a loss that is not restored within a few seconds of the page being on screen counts as failed.
    // The deadline is paused while Dale is hidden and starts fresh each time it comes back on screen.
    let lostTimer: number | undefined;
    let contextLost = false;
    const armDeadline = () => {
      window.clearTimeout(lostTimer);
      lostTimer = contextLost && document.visibilityState !== 'hidden' ? window.setTimeout(() => setFailed(true), CONTEXT_RESTORE_MS) : undefined;
    };
    document.addEventListener('visibilitychange', armDeadline);
    m.on('webglcontextlost', () => { contextLost = true; armDeadline(); });
    m.on('webglcontextrestored', () => { contextLost = false; armDeadline(); });
    if (!tilted) m.touchZoomRotate.disableRotation();
    // The compass shows which way the tilted map faces; a tap lays it flat with north up.
    m.addControl(new NavigationControl({ showCompass: tilted, visualizePitch: tilted }), 'top-right');
    const noteTilt = () => { container.dataset.pitch = String(Math.round(m.getPitch())); };
    m.on('moveend', noteTilt); noteTilt();
    let touched = false; // the rider moved the map: never reframe over their gesture, even one made before the style loaded
    const userMoved = () => { touched = true; following.current = false; framedBus.current = true; setView('manual'); };
    m.on('dragstart', userMoved);
    // On the catch screen a zoom or a turn keeps the bus in the middle; only dragging the map away lets it go.
    if (!chase) for (const kind of ['zoomstart', 'rotatestart', 'pitchstart'] as const) m.on(kind, e => { if (e.originalEvent) userMoved(); });
    m.on('move', () => paintBus(m));
    m.on('style.load', () => {
      styleLoaded = true;
      if (simple && tilted && !start && bus && mine && !touched) keepInView(m, [bus, mine]);
      if (simple && !chase) frameBusAndStop(m);
      m.addSource('route', { type: 'geojson', data: routeData(latest.current.stops, latest.current.path) });
      m.addSource('stops', { type: 'geojson', data: stopData(latest.current.stops) });
      m.addSource('you', { type: 'geojson', data: busData(latest.current.you) });
      m.addSource('others', { type: 'geojson', data: othersData(allOthers.current) });
      drawn.current = { stops: stopKeyOf(latest.current.stops, latest.current.path), bus: busKeyOf(latest.current.bus) };
      // Other buses: small bus pictures with their route number, under the route's own line and stops, so they never hide them. Circles are only ever stops.
      const picture = smallBusImage();
      if (picture) m.addImage('small-bus', picture.data, { pixelRatio: picture.ratio });
      m.addLayer({ id: 'others', type: 'symbol', source: 'others', layout: { 'icon-image': 'small-bus', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 14, 1] } });
      m.addLayer({ id: 'others-route', type: 'symbol', source: 'others', minzoom: 11,
        layout: { 'text-field': ['get', 'route'], 'text-font': ['Noto Sans Medium'], 'text-size': 11, 'text-offset': [0, -0.8], 'text-anchor': 'bottom', 'text-optional': true },
        paint: { 'text-color': inkDark ? '#f2f4f7' : '#111827', 'text-halo-color': inkDark ? '#000000' : '#ffffff', 'text-halo-width': 2.2 } });
      m.addLayer({ id: 'route-casing', type: 'line', source: 'route', paint: { 'line-color': '#000000', 'line-width': 9, 'line-opacity': 0.55 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      m.addLayer({ id: 'route', type: 'line', source: 'route', paint: { 'line-color': presentation === 'transit' ? '#007e93' : '#ffb02e', 'line-width': 5 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      m.addLayer({
        id: 'stops', type: 'circle', source: 'stops',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, ['match', ['get', 'state'], 'alight', 9, 'next', 8, 2], 15, ['match', ['get', 'state'], 'alight', 9, 'next', 8, 5]],
          'circle-color': ['case', ['==', ['get', 'current'], true], '#ffb02e', ['match', ['get', 'state'], 'passed', '#6b7280', 'alight', '#ff5a4f', '#ffffff']],
          'circle-stroke-color': ['match', ['get', 'state'], 'alight', '#ffffff', '#111111'],
          'circle-stroke-width': 2,
        },
      });
      m.addLayer({
        id: 'stop-names', type: 'symbol', source: 'stops', filter: ['in', ['get', 'state'], ['literal', ['next', 'alight']]],
        layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Medium'], 'text-size': 12, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-optional': true },
        paint: { 'text-color': inkDark ? '#f2f4f7' : '#111827', 'text-halo-color': inkDark ? '#000000' : '#ffffff', 'text-halo-width': 1.6 },
      });
      m.addLayer({ id: 'stop-other-names', type: 'symbol', source: 'stops', minzoom: 15,
        filter: ['!', ['in', ['get', 'state'], ['literal', ['next', 'alight']]]],
        layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Medium'], 'text-size': 11, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-optional': true, 'text-padding': 8 },
        paint: { 'text-color': inkDark ? '#f2f4f7' : '#111827', 'text-halo-color': inkDark ? '#000000' : '#ffffff', 'text-halo-width': 1.6 } });
      // The rider's phone: a blue dot with a white ring, the usual "you are here" mark, under the bus.
      m.addLayer({ id: 'you', type: 'circle', source: 'you', paint: { 'circle-radius': 7, 'circle-color': ['case', ['==', ['get', 'stale'], true], '#9ca3af', '#1a73e8'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
      loaded.current = m;
      moveBus(m, latest.current.bus);
      if (following.current && latest.current.bus) setView('bus');
    });
    map.current = m;
    return () => { stopGlide(); marker.current?.pin.remove(); marker.current = undefined; loaded.current = undefined; window.clearTimeout(lostTimer); document.removeEventListener('visibilitychange', armDeadline); const c = m.getCenter(); camera.current = { center: [c.lng, c.lat], zoom: m.getZoom(), tilt: tilted ? { pitch: m.getPitch(), bearing: m.getBearing() } : camera.current?.tilt }; glyphs.dispose(); m.remove(); map.current = undefined; };
  }, [dark, failed, presentation]); // eslint-disable-line react-hooks/exhaustive-deps

  // A failed map tries again by itself when the rider comes back to Dale (a phone often frees graphics then).
  useEffect(() => {
    if (!failed) return;
    const back = () => { if (document.visibilityState === 'visible') setFailed(false); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [failed]);

  // A phone fix can change only its overlay, independently of any camera or tile decisions.
  const phoneLat = you?.lat, phoneLon = you?.lon, phoneStale = you?.stale;
  useEffect(() => {
    const point = phoneLat === undefined || phoneLon === undefined ? undefined : { lat: phoneLat, lon: phoneLon, stale: phoneStale };
    if (map.current) updatePhoneDot(map.current, point);
  }, [phoneLat, phoneLon, phoneStale]);

  // New progress moves the stops and bus without rebuilding the map.
  useEffect(() => {
    const m = map.current;
    // Basemap tiles/glyphs may still be loading after our overlay sources exist.
    if (!m || loaded.current !== m) return;
    const stopKey = stopKeyOf(stops, path), busKey = busKeyOf(bus);
    const stopsChanged = drawn.current.stops !== stopKey, busChanged = drawn.current.bus !== busKey;
    if (stopsChanged) {
      (m.getSource('stops') as GeoJSONSource | undefined)?.setData(stopData(stops));
      (m.getSource('route') as GeoJSONSource | undefined)?.setData(routeData(stops, path));
      drawn.current.stops = stopKey;
    }
    if (busChanged) {
      drawn.current.bus = busKey;
      moveBus(m, bus);
    }
    // Passing a stop changes which stops lie ahead, so re-aim the lead even if the bus has not moved.
    if ((stopsChanged || busChanged) && following.current && bus) { follow(m, shown.current ?? bus); setView('bus'); }
    if (simple && !chase && busChanged) frameBusAndStop(m);
  }, [stops, bus, path]); // eslint-disable-line react-hooks/exhaustive-deps

  // The other buses drive on between their reports too, a few pictures a second: they are small.
  const othersKey = JSON.stringify(others) ?? '', [moving, setMoving] = useState(motionOn);
  // The phone's reduce-motion setting takes effect at once, not at the next report.
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const setting = matchMedia('(prefers-reduced-motion: reduce)');
    const changed = () => { setMoving(motionOn()); if (map.current && loaded.current === map.current) moveBus(map.current, latest.current.bus); };
    setting.addEventListener('change', changed);
    return () => setting.removeEventListener('change', changed);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (el.current) el.current.dataset.others = String(others?.length ?? 0);
    const at = appNow(), { packet, still } = othersPacket(others, at), motion = motionOn();
    tracks.current = startFleetMotion(undefined, packet, at, tracks.current, drawnOthers.current, roads);
    let frame = 0, last = -Infinity;
    const draw = () => {
      drawnOthers.current = fleetMotion(tracks.current, appNow(), !motion);
      allOthers.current = [...still, ...drawnOthers.current];
      (map.current?.getSource('others') as GeoJSONSource | undefined)?.setData(othersData(allOthers.current));
    };
    draw();
    if (failed || !motion || !packet.vehicles.length) return;
    const step = (t: number) => { if (t - last >= OTHERS_FRAME_MS) { last = t; draw(); } frame = requestAnimationFrame(step); };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [othersKey, moving, failed]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Keeps the camera on the bus. A zoom or turn the rider is still making is left alone until it ends. */
  function follow(m: MapLibreMap, at: { lat: number; lon: number }) {
    if (!chase) followBus(m, at, latest.current.stops, Math.max(13.5, m.getZoom()));
    else if (!m.isMoving() && !(near(m.getCenter().lat, at.lat) && near(m.getCenter().lng, at.lon))) m.jumpTo({ center: [at.lon, at.lat], padding: { top: m.getContainer().clientHeight * 0.12, bottom: 0, left: 0, right: 0 } });
  }

  /** Takes a new report: the bus drives on along its road from wherever it is drawn, or glides to a report with no speed. */
  function moveBus(m: MapLibreMap, to: RouteMapProps['bus']) {
    const from = shown.current, motion = motionOn();
    stopGlide();
    if (to?.drive && motion && !to.stale) {
      const drive = startDrive(to.drive, appNow(), from && !from.stale ? { spot: from, drive: driving.current } : undefined);
      driving.current = drive;
      let last = -Infinity;
      const step = (t: number) => {
        if (map.current !== m) return;
        if (t - last >= FRAME_MS) { last = t; place(); }
        glide.current = requestAnimationFrame(step);
      };
      const place = () => {
        const { bearing, ...spot } = driveSpot(drive, appNow()), was = shown.current;
        // A bus standing still is not drawn again; only the catch screen's camera still comes back to it after a zoom.
        const still = !!was && !was.stale && !!marker.current && near(was.lat, spot.lat) && near(was.lon, spot.lon);
        if (!still) drawBus(m, spot, bearing);
        if (following.current && (chase || !still)) follow(m, spot);
      };
      place();
      glide.current = requestAnimationFrame(step);
      return;
    }
    if (to?.stale) {
      // Gone quiet: it stands in gray where it rolled to a stop, never back at its last report.
      const at = { ...quietSpot(to, to.stale, driving.current && from && !from.stale ? from : undefined), stale: to.stale };
      driving.current = undefined;
      drawBus(m, at);
      if (following.current) follow(m, at);
      return;
    }
    driving.current = undefined;
    const total = to ? glideTime(from, to, motion) : 0, turned = to && !to.stale && from && glideMeters(from, to) >= 15 ? bearingBetween(from, to) : undefined;
    if (to && from && total) {
      // The bus glides in a straight line from the last report to this one and stops there (src/domain/busGlide.ts).
      // The camera follows it while the rider is following the bus.
      const start = performance.now();
      const step = (t: number) => {
        if (map.current !== m) return;
        const at = { ...glideAt(from, to, t - start, total), stale: to.stale }, done = t - start >= total;
        drawBus(m, at, turned);
        if (following.current) follow(m, at);
        if (!done) glide.current = requestAnimationFrame(step);
      };
      glide.current = requestAnimationFrame(step);
    } else {
      drawBus(m, to, turned);
      if (to && following.current) follow(m, to);
    }
  }

  /** Draws the bus and records where it is, for the next move and for tests (a bus position, nothing personal). */
  function drawBus(m: MapLibreMap, at: RouteMapProps['bus'], bearing?: number) {
    shown.current = at && { lat: at.lat, lon: at.lon, stale: at.stale }; noteBus(at);
    if (!at) { marker.current?.pin.remove(); marker.current = undefined; heading.current = undefined; return; }
    const { stops: list } = latest.current, ahead = list.find(s => s.state === 'next') ?? list.find(s => s.state !== 'passed');
    // With no movement measured yet, the bus faces the stop it is heading for.
    heading.current = bearing ?? heading.current ?? (ahead ? bearingBetween(at, ahead) : tripBearing(list));
    if (!marker.current) {
      const canvas = document.createElement('canvas');
      canvas.className = 'map-bus'; canvas.setAttribute('aria-hidden', 'true');
      canvas.style.width = canvas.style.height = `${BUS_PICTURE_PX}px`;
      marker.current = { canvas, drawn: '', pin: new Marker({ element: canvas, subpixelPositioning: true }).setLngLat([at.lon, at.lat]).addTo(m) };
    } else marker.current.pin.setLngLat([at.lon, at.lat]);
    paintBus(m);
  }
  /** Repaints the bus only when it, or the map under it, has turned or leaned enough to see. */
  function paintBus(m: MapLibreMap) {
    const pin = marker.current;
    if (!pin || heading.current === undefined) return;
    const turn = Math.round((((heading.current - m.getBearing()) % 360 + 360) % 360) / 2) * 2, lean = Math.round(m.getPitch() / 2) * 2, quiet = !!shown.current?.stale;
    const key = `${turn}/${lean}/${quiet}`;
    if (pin.drawn === key) return;
    pin.drawn = key;
    const ratio = Math.min(3, Math.max(2, window.devicePixelRatio || 1)), context = pin.canvas.getContext('2d');
    pin.canvas.dataset.quiet = String(quiet); pin.canvas.dataset.turn = String(turn);
    pin.canvas.width = pin.canvas.height = Math.round(BUS_PICTURE_PX * ratio);
    if (context) drawBusPicture(context, turn, lean, quiet, ratio);
  }
  function noteBus(at: RouteMapProps['bus']) {
    if (!el.current) return;
    if (at) el.current.dataset.busAt = `${at.lat.toFixed(6)},${at.lon.toFixed(6)}`; else delete el.current.dataset.busAt;
  }

  function frameBusAndStop(m: MapLibreMap) {
    const { bus: b, stops: list } = latest.current, mine = list.find(s => s.state === 'next');
    if (framedBus.current || !b || !mine) return;
    framedBus.current = true;
    m.fitBounds([[Math.min(b.lon, mine.lon), Math.min(b.lat, mine.lat)], [Math.max(b.lon, mine.lon), Math.max(b.lat, mine.lat)]], { padding: tilted ? TILT_FRAME : 36, maxZoom: tilted ? TILT_ZOOM : 14, duration: 0, bearing: m.getBearing() });
    if (tilted) keepInView(m, [b, mine]);
  }

  const back = () => { const m = map.current, at = shown.current; if (!m || !at) return; following.current = true; setView('bus'); m.stop(); follow(m, at); };
  // A labelled region, not an image: it holds the zoom buttons and the attribution link.
  if (failed) return <div className="map-failed"><p className="warn small" role="note">{failedText}</p><button type="button" className="ghost" onClick={() => setFailed(false)}>{text.retry}</button></div>;
  return <>{!simple && <div className="choice-list map-camera-controls">
    <button type="button" className="chip" disabled={!bus} aria-pressed={view === 'bus'} onClick={() => { if (!map.current || !bus) return; following.current = true; setView('bus'); followBus(map.current, bus, stops, tilted ? TILT_ZOOM : 13.5, tilted ? { pitch: TILT_PITCH, bearing: tripBearing(stops) } : undefined); }}>{text.close}</button>
    <button type="button" className="chip" aria-pressed={view === 'route'} onClick={() => { if (!map.current || !stops.length) return; following.current = false; setView('route'); map.current.fitBounds([[Math.min(...stops.map(s => s.lon)), Math.min(...stops.map(s => s.lat))], [Math.max(...stops.map(s => s.lon)), Math.max(...stops.map(s => s.lat))]], { padding: 36, maxZoom: 14, duration: 0, absolutePadding: true, pitch: 0, bearing: 0 }); }}>{text.route}</button>
  </div>}<div className="map-frame"><section className="route-map" ref={el} aria-label={label} data-camera={view} data-presentation={presentation} data-tilt={tilted ? '3d' : 'flat'} data-map-errors="0" />{chase && bus && view === 'manual' && <button type="button" className="map-back" onClick={back}>{text.close}</button>}</div></>;
}

/** The other buses' picture, for the map to draw many times over; nothing where the browser cannot draw. */
function smallBusImage(): { data: ImageData; ratio: number } | undefined {
  const ratio = 3, canvas = document.createElement('canvas');
  canvas.width = SMALL_BUS.width * ratio; canvas.height = SMALL_BUS.height * ratio;
  const context = canvas.getContext('2d');
  if (!context) return;
  drawSmallBus(context, ratio);
  return { data: context.getImageData(0, 0, canvas.width, canvas.height), ratio };
}
/** The same place on the map, to about a centimeter. */
const near = (a: number, b: number) => Math.abs(a - b) < 1e-7;
/** Room around the bus and the stop on the tilted map; more at the bottom, where the map credit sits. */
const TILT_FRAME = { top: 44, bottom: 64, left: 44, right: 44 };
/** fitBounds sizes the view as if the map were flat, so on a tilted map a point near a close corner can land off the side: zoom out until all are on it. */
function keepInView(m: MapLibreMap, points: { lat: number; lon: number }[]) {
  const box = m.getContainer();
  for (let i = 0; i < 12; i += 1) {
    if (points.every(p => onMap(m.project([p.lon, p.lat]), box.clientWidth, box.clientHeight))) return;
    m.setZoom(m.getZoom() - 0.4);
  }
}
/** Buildings drawn standing up, taller ones a deeper blue. Heights come from the map file (OpenStreetMap);
 *  a building with no height on record gets one low storey. */
const BUILDINGS_3D: LayerSpecification = {
  id: 'buildings-3d', type: 'fill-extrusion', source: 'protomaps', 'source-layer': 'buildings', minzoom: 12,
  paint: {
    'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'height'], 8], 0, '#dce8fa', 60, '#aec6ee', 250, '#7ea3e0'],
    'fill-extrusion-height': ['coalesce', ['get', 'height'], 8],
    'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
    'fill-extrusion-opacity': 0.92,
  },
};

function routeData(stops: MapStop[], path?: Line): Feature {
  return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: path?.length ? path.map(p => [p[1], p[0]]) : stops.map((s) => [s.lon, s.lat]) } };
}
const stopKeyOf = (stops: MapStop[], path?: Line) => `${path?.length ?? 0}/${JSON.stringify(stops)}`;
/** The road itself is left out: it is long, and it changes only with the trip. */
const busKeyOf = (bus: RouteMapProps['bus']) => bus ? JSON.stringify({ ...bus, drive: bus.drive && [bus.drive.at, bus.drive.meters, bus.drive.metersPerMs, bus.drive.line.length] }) : '';
/** Splits off the buses that can drive on between reports: those with a trip to tell them apart and a recent report time. */
function othersPacket(others: OtherBus[] | undefined, now: number): { packet: FleetPacket2; still: OtherBus[] } {
  const moving = new Map<string, FleetVehicle2>(), still: OtherBus[] = [];
  for (const bus of others ?? []) {
    const { trip, observedAt, route, lat, lon } = bus;
    if (trip && observedAt && !moving.has(trip) && now - observedAt <= FLEET_MAX_AGE_MS) moving.set(trip, { key: trip, kind: 'bus', route, lat, lon, at: Math.min(observedAt, now) });
    else still.push(bus);
  }
  return { packet: { v: 2, receivedAt: now, sources: { bus: { source: 'NJ Transit', sourceAt: now } }, vehicles: [...moving.values()] }, still };
}
function stopData(stops: MapStop[]): FeatureCollection {
  return { type: 'FeatureCollection', features: stops.map((s) => ({ type: 'Feature', properties: { name: bundledStopLabel(s.name, s.city), state: s.state, current: !!s.current }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) };
}
/** The rider's own motion choices: the Settings switch and the phone's reduce-motion setting. */
function motionOn(): boolean {
  if (typeof requestAnimationFrame !== 'function' || typeof matchMedia !== 'function') return false;
  return document.documentElement?.dataset?.liveMotion !== 'off' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
}
function othersData(others?: readonly { lat: number; lon: number; route: string }[]): FeatureCollection {
  return { type: 'FeatureCollection', features: (others ?? []).map(b => ({ type: 'Feature', properties: { route: b.route }, geometry: { type: 'Point', coordinates: [b.lon, b.lat] } })) };
}
export function updatePhoneDot(map: Pick<MapLibreMap, 'getSource'>, you: RouteMapProps['you']) {
  (map.getSource('you') as GeoJSONSource | undefined)?.setData(busData(you));
}

function busData(bus?: { lat: number; lon: number; stale?: string | boolean }): FeatureCollection {
  return { type: 'FeatureCollection', features: bus ? [{ type: 'Feature', properties: { stale: !!bus.stale }, geometry: { type: 'Point', coordinates: [bus.lon, bus.lat] } }] : [] };
}
