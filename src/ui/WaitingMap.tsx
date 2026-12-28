import { LiveIndicator } from './LiveIndicator';
import { useMemo, useState } from 'react';
import type { Dataset } from '../domain/types';
import type { BusSession } from '../domain/busLock';
import { DEFAULT_TIMING } from '../domain/lock';
import { placedOnTrip, timetablePosition } from '../domain/tripProgress';
import { tripStopTimes } from '../domain/schedule';
import { StreetMap } from './StreetMap';
import { mapIsDark } from './SkinBackdrop';
import type { MapStop } from './RouteMap';
import type { Strings } from './i18n';

/** Only official bus GPS or explicitly labeled timetable interpolation. Never requests phone GPS. */
export function WaitingMap({ ds, session, alightIndex, now, t, estimate }: { ds: Dataset; session: BusSession; alightIndex: number; now: number; t: Strings; estimate: boolean }) {
  const [open, setOpen] = useState(true);
  const stops = useMemo(() => session.departure.pattern.stopIds.map((id) => ds.stops.find((s) => s.id === id)), [ds, session.departure.pattern]);
  const mapStops: MapStop[] = useMemo(() => stops.flatMap((s, i) => s?.lat !== undefined && s.lon !== undefined ? [{ id: s.id, city: s.city, lat: s.lat, lon: s.lon, name: s.name, state: i === alightIndex ? 'alight' as const : i === session.departure.stopIndex ? 'next' as const : 'ahead' as const }] : []), [stops, alightIndex, session.departure.stopIndex]);
  if (!stops.every((s) => s?.lat !== undefined && s.lon !== undefined)) return null;
  const last = session.lock.last;
  const official = last && session.history.some((p) => p.source === 'official' && p.vehicleId === last.vehicleId && p.observedAt === last.observedAt);
  const actual = session.lock.status === 'tracked' && last && official && now - last.observedAt <= DEFAULT_TIMING.staleAfterMs;
  const times = tripStopTimes(ds, session.departure).map((s) => s.at);
  const position = timetablePosition(times, now);
  const from = Math.min(stops.length - 2, Math.floor(position)), fraction = position - from;
  const a = stops[from]!, b = stops[from + 1]!;
  const dot = actual ? { lat: last.lat, lon: last.lon, offTrip: !placedOnTrip({ lat: last.lat, lon: last.lon, at: last.observedAt }, times[0]!, times.at(-1)!, stops[0], stops.at(-1)) } : estimate ? { lat: a.lat! + fraction * (b.lat! - a.lat!), lon: a.lon! + fraction * (b.lon! - a.lon!) } : undefined;
  const dark = mapIsDark();
  return <div className="waiting-map">
    <button className="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t.progress.hideMap : t.progress.showMap}</button>
    {open && <>
      <p><strong><LiveIndicator live={!!actual} />{actual ? t.progress.mapBusSeen : dot ? t.confidence.estimated : t.live.positionUnknown}</strong></p>
      <StreetMap fleet={{ ds, ownTrip: session.departure.tripInstanceId }} ride={{ dep: session.departure, now, ...(actual ? { reports: session.history.filter(p => p.vehicleId === last.vehicleId && p.observedAt <= last.observedAt) } : dot ? { position } : {}) }} text={t.maps} key={session.id} stops={mapStops} bus={dot} dark={!!dark} label={t.live.mapLabel} loadingText={t.progress.mapLoading} failedText={t.progress.mapFailed} />
      <p className="small">{t.progress.mapNote}</p>
    </>}
  </div>;
}
