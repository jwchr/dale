import { routeLabel } from '../domain/routeDisplay';
import { byId } from '../domain/datasetIndex';
import { reportedDestinationArrival, type DestinationArrival as Arrival } from '../domain/destinationArrival';
import { stopNameCase } from '../domain/stopNameCase';
import type { Dataset } from '../domain/types';
import type { BusSession, BusSessionEvent } from '../domain/busLock';
import { tripArrivalAt } from '../domain/schedule';
import { formatTime12 } from '../domain/time';
import { displayStopName, type Strings, type Lang } from './i18n';
export function ArrivalResult({ value, ds, t, lang, tz }: { value: Arrival; ds: Dataset; t: Strings; lang: Lang; tz: string }) {
  const a = t.arrival, clock = (at: number) => formatTime12(at, tz, lang);
  const destination = ds.stops.find(s => s.id === value.stopId)?.terminal === 'GWB' ? t.commuteGwb : stopNameCase(value.destination);
  const estimate = value.source === 'gps_estimate';
  const label = estimate ? a.gps : value.source === 'rider' ? a.rider : a.official;
  const note = estimate ? a.gpsNote : value.source === 'rider' ? a.riderNote : a.officialNote;
  return <>
    <p><strong>{routeLabel(value.route, t.gateTurnpikeExpress)} · {destination}</strong></p>
    <p className="small">{new Intl.DateTimeFormat(lang, { timeZone: tz, dateStyle: 'medium' }).format(value.at)}</p>
    <dl className="arrival-times">{value.scheduledAt !== undefined && <div><dt>{a.scheduled}</dt><dd>{clock(value.scheduledAt)}</dd></div>}
      <div><dt>{label}</dt><dd>{estimate ? '~' : ''}{clock(value.at)}</dd></div></dl>
    {value.scheduledAt !== undefined && <p className="arrival-difference">{a.difference(Math.trunc((value.at - value.scheduledAt) / 60000))}</p>}
    <p className="small">{note}</p>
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
      <p>{destination}</p>{scheduled !== undefined && <p>{a.scheduled}: {formatTime12(scheduled, ds.meta.timezone, lang)}</p>}
      <p><strong>{a.unknown}</strong></p><p className="small">{a.noEvidence}</p>
      {report && <button type="button" onClick={() => onEvent({ type: 'destination_arrival', arrival: report, now })}>{a.confirm(destination)}</button>}
    </>}
  </section>;
}
