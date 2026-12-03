import { useEffect, useState } from 'react';
import type { Lang } from './i18n';
import { formatTime12 } from '../domain/time';
import { formatBytes as size, hourlyPace, isFresh, parseCollection, type CollectionStats } from '../domain/collectionStats';

// Settings → "See everything we record" (owner-approved v3 mock-up, Dec 3, 2026). Counts and sizes come only from the
// Worker's public /v1/collection; numbers the Worker does not keep yet show N/A (Spanish N/D), never a guess.

const NOW: [string, string, string][] = [
  ['getVehiclePositions', 'Buses reporting', 'Autobuses reportando'],
  ['getTripUpdates', 'Bus trips with predictions', 'Viajes con horario previsto'],
  ['getAlerts', 'Bus alerts', 'Avisos de autobús'],
  ['rail-getVehiclePositions', 'Trains reporting', 'Trenes reportando'],
  ['traffic-poll/crossingTimes', 'Crossings timed', 'Cruces medidos'],
  ['traffic-poll/incidents', '511NJ road events', 'Eventos viales 511NJ'],
];
// One card per source: each bullet is one kind of data saved; sizes add up that source's feeds.
type Source = { who: [string, string]; feeds: string[]; items: [string, string][] };
const SOURCES: Source[] = [
  { who: ['NJ Transit buses (statewide)', 'Autobuses de NJ Transit (todo el estado)'], feeds: ['getTripUpdates', 'getVehiclePositions', 'getAlerts', 'busdv-poll', 'busdv-getLocations', 'busdv-getBusRoutes'], items: [
    ['Bus GPS locations', 'Ubicación GPS de autobuses'], ['Predicted arrival times', 'Horarios previstos de llegada'], ['Service alerts', 'Avisos de servicio'],
    ['Stop departure boards', 'Pantallas de salidas en paradas'], ['Stop list', 'Lista de paradas'], ['Route list', 'Lista de rutas'], ['Advisories', 'Advertencias']] },
  { who: ['NJ Transit trains and light rail', 'Trenes y tren ligero de NJ Transit'], feeds: ['rail-getTripUpdates', 'rail-getVehiclePositions', 'rail-getAlerts', 'raildata-poll'], items: [
    ['Train GPS locations', 'Ubicación GPS de trenes'], ['Predicted arrival times', 'Horarios previstos de llegada'], ['Service alerts', 'Avisos de servicio'],
    ['Station departure boards', 'Pantallas de salidas en estaciones'], ['Station messages', 'Mensajes de estación'], ['Advisories', 'Advertencias']] },
  { who: ['Port Authority and 511NJ (saved together)', 'Port Authority y 511NJ (se guardan juntos)'], feeds: ['traffic-poll'], items: [
    ['Tunnel and bridge crossing times', 'Tiempos de túneles y puentes'], ['Crossing alerts and incidents', 'Avisos e incidentes de cruces'],
    ['Bus Terminal incidents', 'Incidentes en la Terminal de Autobuses'], ['PATH arrivals and alerts', 'Llegadas y avisos de PATH'],
    ['511NJ incidents and congestion', 'Incidentes y congestión de 511NJ'], ['511NJ construction and planned work', 'Obras y trabajos planificados de 511NJ'],
    ['511NJ weather and special events', 'Clima y eventos especiales de 511NJ']] },
  { who: ['National Weather Service', 'Servicio Meteorológico Nacional'], feeds: ['weather-poll'], items: [
    ['NJ and NY weather alerts', 'Alertas del clima de NJ y NY'], ['20 airport weather stations', '20 estaciones meteorológicas de aeropuertos'],
    ['Hourly forecasts for 12 places', 'Pronóstico por hora para 12 lugares']] },
];

export function DataUsage({ api, lang, tz }: { api: string; lang: Lang; tz: string }) {
  const [s, setS] = useState<CollectionStats | null>(null);
  const [readAt, setReadAt] = useState(0); // when the answer arrived: every pace and age is measured from it, not from later renders
  const [err, setErr] = useState(false);
  useEffect(() => {
    let live = true;
    fetch(`${api}/v1/collection`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(d => {
      const parsed = parseCollection(d);
      if (!live) return;
      if (parsed) { setReadAt(Date.now()); setS(parsed); } else setErr(true);
    }).catch(() => { if (live) setErr(true); });
    return () => { live = false; };
  }, [api]);
  const es = lang === 'es';
  const na = es ? 'N/D' : 'N/A'; // Spanish: no disponible
  if (err) return <p className="small">{es ? 'No se pudo leer el estado.' : 'Could not read the status.'}</p>;
  if (!s) return <p className="small muted">{es ? 'Cargando…' : 'Loading…'}</p>;
  const pace = (b: number) => hourlyPace(b, s.hour, readAt); // null when the Worker's newest hour is stale
  const show = (n: number | null) => n === null ? na : size(n);
  const totalHour = Object.values(s.feeds).reduce((a, f) => a + f.gzipBytes, 0);
  const total = pace(totalHour);
  const days = (readAt - s.startedAt) / 864e5;
  const label = (en: string, sp: string) => es ? sp : en;
  return (
    <div className="data-usage">
      <div className="card">
        <p className="small muted">{label('Right now', 'Ahora mismo')}</p>
        <table className="small">
          <tbody>
            {NOW.map(([k, en, sp]) => {
              const r = s.records[k];
              const fresh = r !== undefined && isFresh(r.at, readAt); // each row carries its own save time; an old count is not "right now"
              return <tr key={k}><td>{label(en, sp)}<span className="muted high">{r && <>{label(fresh ? 'Saved' : 'Last saved', fresh ? 'Guardado' : 'Último guardado')} {formatTime12(r.at, tz, lang)} · </>}{label("Today's high", 'Máximo de hoy')}: {na}</span></td><td><strong>{fresh ? r.records.toLocaleString(lang) : na}</strong></td></tr>;
            })}
          </tbody>
        </table>
      </div>
      <div className="card">
        <p className="small muted">{label('Storage reserved for saved data', 'Espacio reservado para datos guardados')}</p>
        <p className="total"><strong>{size(s.totalBytes)}</strong> {label(`in ${Math.floor(days)} days`, `en ${Math.floor(days)} días`)}</p>
        <table className="small">
          <tbody>
            <tr><td>{label('Per hour (now)', 'Por hora (ahora)')}</td><td>{show(total)}</td></tr>
            <tr><td>{label('Last 24 hours', 'Últimas 24 horas')}</td><td>{na}</td></tr>
            <tr><td>{label('Last 7 days', 'Últimos 7 días')}</td><td>{na}</td></tr>
            <tr><td>{label('Last 30 days', 'Últimos 30 días')}</td><td>{na}</td></tr>
            <tr><td>{label('Month, estimated', 'Mes, estimado')}</td><td>{show(total === null ? null : total * 24 * 30)}</td></tr>
          </tbody>
        </table>
      </div>
      {SOURCES.map(src => {
        const known = src.feeds.some(k => s.feeds[k]);
        const bytes = src.feeds.reduce((t, k) => t + (s.feeds[k]?.gzipBytes ?? 0), 0);
        const hour = pace(bytes);
        const est = (k: number) => known && hour !== null ? size(hour * k) : na; // no save this hour, or a stale hour: unknown, not zero
        return (
          <div className="card" key={src.who[0]}>
            <p className="source-title"><strong>{label(...src.who)}</strong></p>
            <ul className="small">{src.items.map(([en, sp]) => <li key={en}>{label(en, sp)}</li>)}</ul>
            <table className="small">
              <tbody>
                <tr><td>{label('Per hour (measured now)', 'Por hora (medido ahora)')}</td><td>{est(1)}</td></tr>
                <tr><td>{label('Per day (estimated)', 'Por día (estimado)')}</td><td>{est(24)}</td></tr>
                <tr><td>{label('Per week (estimated)', 'Por semana (estimado)')}</td><td>{est(24 * 7)}</td></tr>
                <tr><td>{label('Per month (estimated)', 'Por mes (estimado)')}</td><td>{est(24 * 30)}</td></tr>
                <tr><td>{label('Per year (estimated)', 'Por año (estimado)')}</td><td>{est(24 * 365)}</td></tr>
              </tbody>
            </table>
          </div>
        );
      })}
      <div className="card">
        <p className="small muted">{label('Not recorded: NYPD (no live feed), 511NY (needs a sign-up), MTA, NJ Turnpike, traffic cameras.', 'No se graba: NYPD (sin datos en vivo), 511NY (requiere registro), MTA, NJ Turnpike, cámaras de tráfico.')}</p>
        <p className="small muted">{label('Estimates assume every hour is like this one; rush hours are bigger, nights smaller.', 'Los estimados suponen que cada hora es como esta; las horas pico son mayores y las noches menores.')}</p>
      </div>
    </div>
  );
}
