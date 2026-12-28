import { useMemo, type ReactNode } from 'react';
import type { BusSession } from '../domain/busLock';
import { chaseFixProblem } from '../data/carDrives';
import { LIVE_MAX_AGE_MS, liveApiUrl } from '../domain/liveBus';
import { roadHeading, straightHeading } from '../domain/deadReckon';
import { distanceM } from '../domain/direction';
import { addRoadSample, roadSpeeds, type RoadSample } from '../domain/busCheck';
import { reportedRouteDistance, roadSamples } from '../domain/routeDistance';
import { tripStopTimes } from '../domain/schedule';
import type { Dataset, Departure } from '../domain/types';
import { LiveSpeeds } from './BusSpeeds';
import { busCheckStrings } from './busCheckStrings';
import { earlierClock } from './EarlierBuses';
import { displayStopName, strings, type Lang } from './i18n';
import { mapIsDark } from './SkinBackdrop';
import type { MapStop } from './RouteMap';
import { RouteDistance } from './RouteDistance';
import { StreetMap } from './StreetMap';
import { useRouteGeometry } from './useRouteGeometry';
import type { usePhoneFix } from './usePhoneFix';

/**
 * Chase / follow screen: the bus's speed, then its map, then `children` (Intercept), in that order (D133). The map is always
 * open (Jeff, Dec 21) and the bus drives along its road between GPS reports at its last measured speed. The rider's own phone
 * location is opt-in and stays on the phone: with it, the screen names the closest stop ahead of the bus and when the bus reaches it.
 * Distances are road distances from the bus (route geometry), never straight lines; straight lines only pick the closest stop.
 */
export function FollowMap({ ds, dep, session, lang, now, from, predictionFor, findMe, carOpen, bestIndex, toggleLocation, phone, gps, children }: {
  ds: Dataset; dep: Departure; session: BusSession; lang: Lang; now: number; from: number; predictionFor: (index: number) => { at: number; observedAt: number } | undefined;
  findMe: boolean; carOpen: boolean; /** The stop to drive to, named on the map. */ bestIndex?: number; toggleLocation: () => void; children?: ReactNode;
} & ReturnType<typeof usePhoneFix>) {
  const t = strings[lang], s = t.earlierBuses;
  const geometry = useRouteGeometry(ds, liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV));
  const { lock } = session, last = lock.last;
  const stopById = (id: string) => ds.stops.find(z => z.id === id);
  const live = !!last && lock.status === 'tracked' && now - last.observedAt <= LIVE_MAX_AGE_MS;
  const times = useMemo(() => tripStopTimes(ds, dep), [ds, dep]);
  const mapStops: MapStop[] = useMemo(() => dep.pattern.stopIds.flatMap((id, i) => {
    const stop = stopById(id);
    return stop?.lat !== undefined && stop.lon !== undefined
      ? [{ id, city: stop.city, lat: stop.lat, lon: stop.lon, name: stop.name, state: i <= from ? 'passed' as const : i === from + 1 ? 'next' as const : i === bestIndex ? 'alight' as const : 'ahead' as const }] : [];
  }), [ds, dep.pattern, from, bestIndex]);
  const ahead = dep.pattern.stopIds.map((id, index) => ({ index, stop: stopById(id) }))
    .filter((x): x is { index: number; stop: NonNullable<typeof x.stop> } => x.index > from && !session.stopChanges?.indices.includes(x.index) && x.stop?.lat !== undefined && x.stop.lon !== undefined);
  const nearest = phone && ahead.length ? ahead.reduce((best, x) =>
    distanceM(phone, { lat: x.stop.lat!, lon: x.stop.lon! }) < distanceM(phone, { lat: best.stop.lat!, lon: best.stop.lon! }) ? x : best) : undefined;
  const prediction = nearest ? predictionFor(nearest.index) : undefined;
  const timetable = nearest ? times[nearest.index] : undefined;
  // A cancelled bus is not arriving: no time to the rider.
  const reachAt = lock.status === 'cancelled' ? undefined : prediction?.at ?? timetable?.at;
  // Stops later in the trip that have no map coordinates, or that the trip skips, are not proof the bus passed the rider.
  const laterStops = dep.pattern.stopIds.some((_, i) => i > from);
  const record = last ? session.history.slice().reverse().find(p => p.vehicleId === last.vehicleId && p.observedAt === last.observedAt) : undefined;
  const road = nearest && live && record?.source === 'official' ? reportedRouteDistance(ds, geometry, dep.tripId, dep.serviceDate, nearest.index, last, now, record.receivedAt, lock.vehicleId) : undefined;
  // D98: the bus's speed right under its map, from the road it covered between its own GPS reports. NJ Transit sends no speed.
  const samples = useMemo(() => roadSamples(ds, geometry, dep.tripId, dep.serviceDate, lock.vehicleId, session.history)
    .reduce<RoadSample[]>(addRoadSample, []), [ds, geometry, dep.tripId, dep.serviceDate, lock.vehicleId, session.history]);
  // Speed belongs to the report whose age shows above it; when that report is off the road shape, the speed is unknown.
  const speeds = last && samples[samples.length - 1]?.observedAt === last.observedAt ? roadSpeeds(samples, now) : {};
  const trip = geometry?.trips[dep.tripId], road3 = trip && geometry.shapes[trip.shapeId]?.points;
  const stopTimes = samples.length === 1 && trip ? ahead.flatMap(({ index }) => {
    const at = predictionFor(index)?.at, meters = trip.stopMeters[index];
    return at === undefined || meters === undefined ? [] : [{ meters, at }];
  }) : [];
  const drive = useMemo(() => {
    if (!last || !live) return undefined;
    // Off its road, the bus stays where it was reported until the next report.
    if (trip && road3) return samples[samples.length - 1]?.observedAt === last.observedAt ? roadHeading(road3, trip.stopMeters[trip.stopMeters.length - 1]!, samples, stopTimes) : undefined;
    return straightHeading(session.history.filter(p => p.vehicleId === last.vehicleId && p.observedAt <= last.observedAt).sort((a, b) => a.observedAt - b.observedAt));
  }, [trip, road3, samples, last, live, session.history, JSON.stringify(stopTimes)]); // eslint-disable-line react-hooks/exhaustive-deps
  const bus = last ? { lat: last.lat, lon: last.lon, ...(live ? { drive } : { stale: true }) } : undefined;
  const mapPhone = phone && { lat: phone.lat, lon: phone.lon, stale: carOpen && (gps !== 'on' || !!chaseFixProblem(phone, now)) };
  if (mapStops.length < 2) return <>{children}</>;
  const meText = gps === 'asking' ? s.meAsking : gps === 'denied' ? s.meDenied : gps === 'failed' || gps === 'unsupported' ? s.meFailed : undefined;
  return <section className="follow-map" aria-labelledby="follow-map-heading">
    {live && samples.length > 0 && <LiveSpeeds v={speeds} s={busCheckStrings[lang]} />}
    <h2 id="follow-map-heading" className="sr-only">{s.mapTitle}</h2>
    {!bus && <p className="small muted">{s.mapNoBus}</p>}
    <StreetMap fleet={{ ds, ownTrip: dep.tripInstanceId }} simple chase now={now} path={road3} text={t.maps} stops={mapStops} bus={bus} {...(mapPhone ? { you: mapPhone } : {})} dark={typeof document !== 'undefined' && !!mapIsDark()}
      label={t.live.mapLabel} loadingText={t.progress.mapLoading} failedText={t.progress.mapFailed} under={children} />
    {bus && last && <p className="small muted">{live ? s.mapBus : s.mapBusOld} · {t.gateReceiptAge(Math.max(0, now - last.observedAt))}{live && drive && drive.metersPerMs > 0 && <> · {s.mapBetween}</>}</p>}
    {!carOpen && <div className="follow-map-me">
      <button type="button" onClick={toggleLocation}>{findMe ? s.hideMe : s.showMe}</button>
      {meText && <p className="small warn" role="status">{meText}</p>}
      {phone && (nearest
        ? <p role="status">{s.nearest(displayStopName(nearest.stop, t))}
          {reachAt !== undefined && <><br />{s.reaches(`${!prediction && timetable?.estimated ? '~' : ''}${earlierClock(ds, lang, now, reachAt)}`, Math.round((reachAt - now) / 60_000))}<span className="small muted"> · {prediction ? s.prediction : s.scheduleSource}</span></>}
          {road && <><br /><RouteDistance value={road} lang={lang} now={now} /></>}</p>
        : !laterStops ? <p role="status">{s.passedYou}</p> : null)}
    </div>}
  </section>;
}
