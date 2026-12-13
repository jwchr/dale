import { routeLabel } from '../domain/routeDisplay';
import { byId } from '../domain/datasetIndex';
import { reportedDestinationArrival, type DestinationArrival as Arrival } from '../domain/destinationArrival';
import type { Dataset } from '../domain/types';
import type { BusSession, BusSessionEvent } from '../domain/busLock';
import { tripArrivalAt } from '../domain/schedule';
import { formatTime12 } from '../domain/time';
import { serverClockTime } from '../domain/phoneClock';
import { displayStopName, type Strings, type Lang } from './i18n';
export function ArrivalResult({ value, ds, t, lang, tz }: { value: Arrival; ds: Dataset; t: Strings; lang: Lang; tz: string }) {
  const a = t.arrival, clock = (at: number) => formatTime12(at, tz, lang);
  const at = serverClockTime(value.at, value.clockOffsetMs);
  const destination = ds.stops.find(s => s.id === value.stopId)?.terminal === 'GWB' ? t.commuteGwb : value.destination;
  return <>
    <p><strong>{routeLabel(value.route, t.gateTurnpikeExpress)} · {destination}</strong></p>
    <p className="small">{new Intl.DateTimeFormat(lang, { timeZone: tz, dateStyle: 'medium' }).format(at)}</p>
    <dl className="arrival-times"><div><dt>{a.scheduled}</dt><dd>{value.scheduledAt === undefined ? a.scheduleUnknown : clock(value.scheduledAt)}</dd></div>
      <div><dt>{value.source === 'rider' ? a.rider : a.official}</dt><dd>{clock(at)}</dd></div></dl>
    {value.scheduledAt !== undefined && <p className="arrival-difference">{a.difference(Math.trunc((at - value.scheduledAt) / 60000))}</p>}
    <p className="small">{value.source === 'rider' ? a.riderNote : a.officialNote}</p>
    <p className="small muted">{a.local}</p>
  </>;
}
export function DestinationArrival({ ds, session, index, now, t, lang, onEvent }: { ds: Dataset; session: BusSession; index: number; now: number; t: Strings; lang: Lang; onEvent: (event: BusSessionEvent) => void }) {
  const { stops, trips } = byId(ds);
  const dep = session.departure, stop = stops.get(dep.pattern.stopIds[index] ?? ''), trip = trips.get(dep.tripId);
  if (dep.stopIndex === null || !stop || !trip || index <= dep.stopIndex) return null;
  const value = session.destinationArrival, scheduled = tripArrivalAt(ds, trip, dep.serviceDate, index), a = t.arrival;
  const report = reportedDestinationArrival(ds, session, index, now), destination = displayStopName(stop, t);
  return <section className="destination-arrival" aria-label={a.title}>
    <h4>{a.title}</h4>
    {value ? <ArrivalResult value={value} ds={ds} t={t} lang={lang} tz={ds.meta.timezone} /> : <>
      <p>{destination}</p><p>{scheduled === undefined ? a.scheduleUnknown : `${a.scheduled}: ${formatTime12(scheduled, ds.meta.timezone, lang)}`}</p>
      <p><strong>{a.unknown}</strong></p><p className="small">{a.noEvidence}</p>
      {report && <button type="button" onClick={() => onEvent({ type: 'destination_arrival', arrival: report, now })}>{a.confirm(destination)}</button>}
    </>}
  </section>;
}
